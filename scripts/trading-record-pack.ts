import { deskTimeZone } from "../src/config";
/** Private, descriptive export. No owner identifiers or instrument lists belong in this file. */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { aggregateTrades, addDays, type Trade } from "../src/mirror";
import { publicFlexPath } from "../src/data/flex-accounts";
import type { ClosedLot, FlexCorporateAction, FlexTransfer, FlexTrade } from "../src/data/flex";

type Price = { date: string; close: number; currency: string; source: string; adjustment?: string };
type Nav = { account: string; date: string; value: number; currency: string; source: string };
type Label = { label: "core" | "speculative"; source: string };
type Mark = { account: string; instrument: string; quantity: number; date: string; price: number; currency: string; source: string };
export type PackInput = {
  corporateActions?: FlexCorporateAction[];
  closedLots?: ClosedLot[]; transfers?: FlexTransfer[];
  accountCoverage?: { account: string; from: string; to: string; gaps: { from: string; to: string }[]; currency?: string }[];
  trades: FlexTrade[]; from: string; asOf: string; coveredThrough: string; baseCurrency: string; currentAccount?: string;
  benchmark: { symbol: string; currency: string; evidence: string; bars: Price[] };
  prices: Record<string, Price[]>; nav: Nav[]; labels: Record<string, Label>; marks?: Mark[];
  expectedSessions?: Record<string, string[]>;
  gaps?: { from: string; to: string }[];
};
type Cell = string | number | null;
export type DecisionRow = Record<string, Cell>;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const days = (a: string, b: string) => (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5;
const instrument = (t: FlexTrade) => t.conId ? `contract:${t.conId}` : `${t.assetClass}:${t.symbol}:${t.currency}`;
const round = (x: number) => Math.round(x * 1e6) / 1e6;
const median = (xs: number[]) => { const s = xs.toSorted((a, b) => a - b); return s.length ? (s[Math.floor((s.length - 1) / 2)]! + s[Math.floor(s.length / 2)]!) / 2 : null; };
const band = (n: number | null) => n === null ? "missing" : n <= 5 ? "0–5 days" : n <= 30 ? "6–30 days" : n <= 90 ? "31–90 days" : n <= 365 ? "91–365 days" : "366+ days";
const key = (t: Pick<FlexTrade, "account" | "symbol" | "side" | "date" | "assetClass">) => JSON.stringify([t.account, t.symbol, t.side, t.date, t.assetClass]);
// Broker descriptions of broad index funds, abbreviated or not (brokers often shorten MSCI to "MS").
const BROAD_INDEX_FUND = /\b(S&P\s*500|NASDAQ[ -]?100|MS(CI)? (WORLD|USA?|EUROPE|EMERGING|EM|ACWI)|FTSE (ALL.WORLD|100|250)|RUSSELL (1000|2000|3000)|TOTAL STOCK MARKET)\b/i;
// European exchange-traded products quoted in USD: the US-only fallback must never resolve them to a US ticker.
// Product words and European fund wrappers first, then the common European crypto and commodity product issuers
// whose USD lines are European listings. Issuers that also run US-listed funds under the same brand are left out,
// so a US fund keeps its US fallback.
const EUROPEAN_PRODUCT = /\b(ETP|ETC|UCITS|I?CAV|SICAV|PHYSICAL|WISDOMTREE|21SHARES|COINSHARES|XBT PROVIDER|VALOUR|HANETF|BOOST|BITWISE EUROPE|SECURITIES (JERSEY|IRELAND))\b/i;

/** Same decision aggregator as scoreboard, isolated by account to prevent cross-account lots. */
function groups(trades: FlexTrade[]) {
  const accounts = [...new Set(trades.map(t => t.account))];
  return accounts.flatMap(account => {
    const raw = trades.filter(t => t.account === account);
    const members = new Map<string, FlexTrade[]>();
    for (const t of raw) { const k = key(t); members.set(k, [...(members.get(k) ?? []), t]); }
    return aggregateTrades(raw.map(t => ({ ...t, valueBase: positive(t.fxRateToBase) ? t.quantity * t.price * t.fxRateToBase : undefined })) as Trade[])
      .map(t => ({ ...members.get(key({ ...t, account, symbol: t.symbol! }))![0]!, ...t, account,
        raw: members.get(key({ ...t, account, symbol: t.symbol! }))! }));
  }).sort((a, b) => a.date.localeCompare(b.date) || (a.side === b.side ? 0 : a.side === "BUY" ? -1 : 1) || a.symbol!.localeCompare(b.symbol!));
}

/** Pure calculation seam. Empty cells mean missing, never a zero return or an invented FX rate. */
export function buildTradingPack(input: PackInput) {
  const comparable = (t: FlexTrade) => {
    const currency = input.accountCoverage?.find(c => c.account === t.account)?.currency;
    return currency && currency !== input.baseCurrency ? { ...t, fxRateToBase: t.currency === input.baseCurrency ? 1 : undefined } : t;
  };
  const normalized = input.trades.map(comparable);
  const all = groups(normalized.filter(t => t.date <= input.asOf));
  const fxObservations = new Map<string, number[]>();
  for (const t of normalized) if (positive(t.fxRateToBase)) {
    const k = JSON.stringify([t.account, t.date, t.currency]);
    fxObservations.set(k, [...(fxObservations.get(k) ?? []), t.fxRateToBase]);
  }
  const fx = (account: string | undefined, date: string, currency: string): number | null => {
    if (currency === input.baseCurrency) return 1;
    const values = fxObservations.get(JSON.stringify([account, date, currency]));
    return values?.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };
  const basePrice = (account: string | undefined, p: Price | undefined): number | null => {
    if (!p) return null;
    const rate = fx(account, p.date, p.currency);
    return rate === null ? null : p.close * rate;
  };
  const exact = (bars: Price[], date: string) => bars.find(b => b.date === date);
  // Roll weekend endpoints back to Friday only. A missing weekday/holiday close stays missing;
  // without a native venue calendar it cannot be distinguished from a data gap.
  const horizonPrice = (bars: Price[], date: string) => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return exact(bars, addDays(date, weekday === 0 ? -2 : weekday === 6 ? -1 : 0));
  };
  const benchmarkReturn = (account: string | undefined, start: string, end: string) => {
    const first = exact(input.benchmark.bars, start), last = exact(input.benchmark.bars, end);
    if (first?.adjustment !== last?.adjustment) return null;
    const a = basePrice(account, first), b = basePrice(account, last);
    return a !== null && b !== null ? b / a - 1 : null;
  };
  const crossesGap = (a: string, b: string, account?: string) => {
    const coverage = input.accountCoverage?.find(c => c.account === account);
    return (coverage?.gaps ?? input.gaps ?? []).some(g => g.from <= b && g.to >= a);
  };
  type Group = typeof all[number];
  type Piece = { quantity: number; end: string; baseExit: number | null; source: string; open: boolean; brokerMatched?: boolean };
  type Lot = { group: Group; left: number; pieces: Piece[]; account: string; transferred: boolean; factor: number; entered: string };
  const queues = new Map<string, Lot[]>(), buys = new Map<Group, Lot[]>(), sales = new Map<Group, { quantity: number; start: string }[]>();
  const unknown = new Set<Group>(), ageSource = new Map<Group, string>();
  const accountIds = new Set([input.currentAccount, ...input.trades.map(t => t.account)].filter((a): a is string => !!a));
  type Move = { date: string; from: string; to: string; identity: string; quantity: number };
  const moveSides = new Map<string, { inbound: Move[]; outbound: Move[] }>(), seenTransferIds = new Set<string>();
  for (const t of input.transfers ?? []) {
    if (!positive(t.quantity) || t.assetClass !== "STK" || !t.counterpartAccount || !accountIds.has(t.account) || !accountIds.has(t.counterpartAccount)) continue;
    const from = t.direction === "IN" ? t.counterpartAccount : t.account, to = t.direction === "OUT" ? t.counterpartAccount : t.account;
    // Only an explicitly recorded predecessor -> current movement joins inventories.
    if (from === to || from === input.currentAccount || to !== input.currentAccount || t.direction === "UNKNOWN") continue;
    const identity = t.conId ? `contract:${t.conId}` : `${t.assetClass}:${t.symbol}:${t.currency}`;
    const id = t.transactionID ? JSON.stringify([t.account, t.transactionID]) : undefined;
    if (id && seenTransferIds.has(id)) continue;
    if (id) seenTransferIds.add(id);
    const k = JSON.stringify([from, to, t.date, identity]);
    const sides = moveSides.get(k) ?? { inbound: [], outbound: [] };
    sides[t.direction === "IN" ? "inbound" : "outbound"].push({ date: t.date, from, to, identity, quantity: t.quantity });
    moveSides.set(k, sides);
  }
  // Both accounts can report the same movement with different transaction IDs.
  // Prefer incoming rows, retaining genuinely separate same-day transfers of equal size.
  const moves = [...moveSides.values()].flatMap(s => s.inbound.length ? s.inbound : s.outbound);
  type Event = { date: string; group?: Group; move?: Move; split?: FlexCorporateAction };
  const events: Event[] = [...all.map(group => ({ date: group.date, group })), ...moves.filter(m => m.date <= input.asOf).map(move => ({ date: move.date, move })),
    ...(input.corporateActions ?? []).filter(s => s.date <= input.asOf).map(split => ({ date: split.date, split }))];
  events.sort((a, b) => a.date.localeCompare(b.date) || (a.split ? -1 : b.split ? 1 : a.move ? -1 : b.move ? 1 : 0));
  const seenSplits = new Set<string>();
  for (const event of events) {
    if (event.split) {
      const s = event.split, identity = s.conId ? `contract:${s.conId}` : `${s.assetClass}:${s.symbol}:${s.currency}`;
      const k = JSON.stringify([s.account, s.date, identity, s.actionID ?? "", s.ratio]);
      if (seenSplits.has(k)) continue; seenSplits.add(k);
      const queue = queues.get(JSON.stringify([s.account, identity])) ?? [];
      for (const lot of queue.filter(l => l.left > 1e-8)) {
        if (!positive(s.ratio)) { unknown.add(lot.group); continue; }
        // Quantities become post-split units. Pieces remain in original-buy units;
        // factor converts each later exit/mark price back to that buy's cost basis.
        lot.left *= s.ratio; lot.factor *= s.ratio;
      }
      continue;
    }
    if (event.move) {
      const m = event.move, source = queues.get(JSON.stringify([m.from, m.identity])) ?? [], targetKey = JSON.stringify([m.to, m.identity]);
      const target = queues.get(targetKey) ?? [];
      // Do not fabricate missing opening inventory or silently perform a partial transfer.
      if (source.reduce((n, l) => n + l.left, 0) + 1e-6 < m.quantity) {
        for (const lot of [...source, ...target]) unknown.add(lot.group);
        continue;
      }
      let left = m.quantity;
      for (const lot of source) {
        const q = Math.min(left, lot.left); if (q <= 1e-8) continue;
        if (crossesGap(lot.entered, m.date, m.from)) unknown.add(lot.group);
        lot.left -= q; left -= q;
        const moved: Lot = { group: lot.group, left: q, pieces: [], account: m.to, transferred: true, factor: lot.factor, entered: m.date };
        target.push(moved); buys.get(lot.group)!.push(moved);
      }
      target.sort((a, b) => a.group.date.localeCompare(b.group.date)); queues.set(targetKey, target);
      continue;
    }
    const g = event.group!;
    if (g.assetClass !== "STK" || !positive(g.quantity) || !positive(g.price) || !g.account) { unknown.add(g); continue; }
    const queueKey = JSON.stringify([g.account, instrument(g)]), queue = queues.get(queueKey) ?? [];
    if (g.raw.some(t => (t.side === "BUY" && t.openClose === "C") || (t.side === "SELL" && t.openClose === "O"))) { unknown.add(g); continue; }
    if (g.side === "BUY") {
      const lot: Lot = { group: g, left: g.quantity, pieces: [], account: g.account, transferred: false, factor: 1, entered: g.date };
      queue.push(lot); buys.set(g, [lot]); queues.set(queueKey, queue);
    } else {
      const native = (input.closedLots ?? []).filter(l => l.account === g.account && l.date === g.date && l.side === g.side && l.assetClass === g.assetClass
        && (l.conId && g.conId ? l.conId === g.conId : l.symbol === g.symbol && (!l.currency || l.currency === g.currency)));
      const nativeComplete = native.length > 0 && native.every(l => positive(l.quantity) && l.opened && /^\d{4}-\d{2}-\d{2}$/.test(l.opened) && addDays(l.opened, 0) === l.opened && l.opened <= g.date)
        && Math.abs(native.reduce((n, l) => n + l.quantity!, 0) - g.quantity) < 1e-6;
      const targets = nativeComplete ? native.map(l => ({ quantity: l.quantity!, start: l.opened! })) : [{ quantity: g.quantity, start: undefined }];
      const matched: { quantity: number; start: string }[] = [];
      let missing = false, transferred = false;
      for (const target of targets) {
        let left = target.quantity;
        for (const lot of queue) {
          if (target.start && lot.group.date !== target.start) continue;
          const q = Math.min(left, lot.left); if (q <= 1e-8) continue;
          if (crossesGap(lot.entered, g.date, g.account)) { unknown.add(lot.group); unknown.add(g); }
          matched.push({ quantity: q, start: lot.group.date }); transferred ||= lot.transferred;
          lot.pieces.push({ quantity: q / lot.factor, end: g.date, baseExit: g.valueBase === undefined ? null : g.valueBase / g.quantity * lot.factor,
            source: "quantity-weighted execution price and native execution FX", open: false, brokerMatched: nativeComplete });
          lot.left -= q; left -= q;
        }
        missing ||= left > 1e-6;
      }
      sales.set(g, nativeComplete ? targets.map(t => ({ quantity: t.quantity, start: t.start! })) : matched);
      ageSource.set(g, nativeComplete ? "IBKR closed lots" : transferred ? "oldest-first matching across recorded transfer" : "oldest-first matching");
      if (missing) { unknown.add(g); for (const lot of queue) unknown.add(lot.group); }
    }
  }
  const rows: DecisionRow[] = [];
  for (const g of all.filter(g => g.date >= input.from)) {
    const label = input.labels[g.symbol!] ?? { label: "speculative", source: "default: no explicit Book core/speculative label and no broad index/bitcoin-plan classification" };
    const nav = input.nav.filter(n => n.account === g.account && n.currency === input.baseCurrency && n.date <= g.date && days(n.date, g.date) <= 3 && positive(n.value))
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    const row: DecisionRow = { day: g.date, side: g.side, symbol: g.symbol!, account: !g.account ? "missing" : g.account === input.currentAccount ? "current" : g.accountLabel ?? "old",
      asset_class: g.assetClass, quantity: g.quantity ?? null, quantity_unit: g.assetClass === "STK" ? "shares or fund units" : g.assetClass === "OPT" ? "contracts" : "native units",
      currency: g.currency ?? null, base_currency: input.baseCurrency, executions: g.raw.length,
      size_pct_portfolio: nav && g.valueBase !== undefined && g.assetClass === "STK" ? g.valueBase / nav.value * 100 : null,
      portfolio_value_date: nav?.date ?? null, portfolio_value_source: nav?.source ?? null,
      classification: label.label, classification_source: label.source,
      holding_days: null, holding_min_days: null, holding_max_days: null, holding_band: "missing", holding_status: "missing", holding_source: null, sold_quantity: null, open_quantity: null,
      buy_return_pct: null, buy_fund_return_pct: null, buy_excess_pp: null, buy_last_exit_or_mark_day: null,
      sale_30_target_day: null, sale_30_price_day: null, sale_30_return_pct: null, sale_30_fund_return_pct: null, sale_30_excess_pp: null,
      sale_90_target_day: null, sale_90_price_day: null, sale_90_return_pct: null, sale_90_fund_return_pct: null, sale_90_excess_pp: null,
      pre_5_return_pct: null, pre_20_return_pct: null, pre_5_start_day: null, pre_20_start_day: null, pre_end_day: null,
      pre_bucket: "missing", pre_5_largest_move_pct: null, pre_5_largest_move_day: null, pre_20_largest_move_pct: null, pre_20_largest_move_day: null,
      pre_calendar_basis: input.expectedSessions?.[g.symbol!] ? "independent US market session history and desk calendar" : "observed venue closes; independent calendar unavailable",
      price_source: null, price_adjustment: null, gaps: null };
    const issues: string[] = [];
    const bars = input.prices[g.symbol!] ?? [];
    if (bars.length) { row.price_source = [...new Set(bars.map(b => b.source))].join("; "); row.price_adjustment = [...new Set(bars.map(b => b.adjustment ?? "unknown"))].join("; "); }
    if (g.assetClass !== "STK") issues.push("Non-share instrument: size, FIFO share holding time and share returns are not calculated");
    else {
      const before = bars.filter(p => p.date < g.date), end = before.at(-1);
      for (const n of [5, 20]) {
        const window = before.slice(-(n + 1)), start = window.length === n + 1 ? window[0] : undefined;
        const expected = input.expectedSessions?.[g.symbol!]?.filter(d => d < g.date).slice(-(n + 1));
        if (!start || !end || expected && (expected.length !== n + 1 || expected.some((d, i) => d !== window[i]?.date)) || days(end.date, g.date) > 4 || new Set(window.map(p => p.adjustment)).size > 1 || window.some((p, i) => i > 0 && days(window[i - 1]!.date, p.date) > 4)) { issues.push(`Missing complete pre-decision ${n}-session price window on one adjustment basis`); continue; }
        const moves = window.slice(1).map((p, i) => ({ date: p.date, pct: (p.close / window[i]!.close - 1) * 100 })).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct));
        row[`pre_${n}_start_day`] = start.date; row.pre_end_day = end.date;
        row[`pre_${n}_return_pct`] = (end.close / start.close - 1) * 100;
        row[`pre_${n}_largest_move_pct`] = moves[0]!.pct; row[`pre_${n}_largest_move_day`] = moves[0]!.date;
      }
      if (typeof row.pre_20_return_pct === "number") row.pre_bucket = row.pre_20_return_pct >= 10 - 1e-9 ? "run-up" : row.pre_20_return_pct <= -10 + 1e-9 ? "drop" : "neither";
      if (!nav) issues.push("No same-account native portfolio value on/before decision within three calendar days");
      if (g.valueBase === undefined) issues.push("Execution conversion to base currency missing");
      if (unknown.has(g)) issues.push("FIFO incomplete: missing opening shares, unsupported short position or reporting gap");
      if (g.side === "BUY" && buys.has(g)) {
        const lots = buys.get(g)!, lot = { left: lots.reduce((n, l) => n + l.left / l.factor, 0), pieces: lots.flatMap(l => l.pieces) }, pieces = [...lot.pieces];
        row.holding_source = lots.some(l => l.transferred) ? "oldest-first matching across recorded transfer" : "oldest-first matching";
        row.sold_quantity = g.quantity! - lot.left; row.open_quantity = lot.left;
        let openVerified = lot.left <= 1e-6;
        if (lot.left > 1e-6) {
          openVerified = true;
          for (const segment of lots.filter(l => l.left > 1e-6)) {
            const remaining = (queues.get(JSON.stringify([segment.account, instrument(g)])) ?? []).reduce((n, l) => n + l.left, 0);
            const mark = input.marks?.find(m => m.account === segment.account && m.instrument === instrument(g) && m.date === input.asOf && Math.abs(m.quantity - remaining) < 1e-6);
            openVerified &&= !!mark && !crossesGap(segment.entered, input.asOf, segment.account);
            if (mark) { const value = basePrice(segment.account, { ...mark, close: mark.price }); pieces.push({ quantity: segment.left / segment.factor, end: mark.date, baseExit: value === null ? null : value * segment.factor, source: mark.source, open: true }); }
            else issues.push("Remaining FIFO shares not reconciled to a same-day account quantity and mark");
          }
        }
        if (lot.pieces.some(p => p.brokerMatched)) {
          row.holding_source = lot.left <= 1e-6 && lot.pieces.every(p => p.brokerMatched) ? "IBKR closed lots" : "IBKR closed lots and oldest-first matching";
          if (lots.some(l => l.transferred)) row.holding_source += " across recorded transfer";
        }
        row.holding_status = lot.left <= 1e-6 ? "closed" : lot.pieces.length ? "partly open" : "open";
        if (!unknown.has(g) && openVerified && pieces.length) {
          row.holding_days = pieces.reduce((n, p) => n + p.quantity * days(g.date, p.end), 0) / g.quantity!;
          row.holding_min_days = Math.min(...pieces.map(p => days(g.date, p.end))); row.holding_max_days = Math.max(...pieces.map(p => days(g.date, p.end)));
          row.buy_last_exit_or_mark_day = pieces.map(p => p.end).sort().at(-1)!;
          const cost = g.valueBase;
          const refs = pieces.map(p => benchmarkReturn(g.account, g.date, p.end));
          if (positive(cost) && pieces.every(p => p.baseExit !== null)) row.buy_return_pct = (pieces.reduce((n, p) => n + p.quantity * p.baseExit!, 0) / cost - 1) * 100;
          if (refs.every(r => r !== null)) row.buy_fund_return_pct = refs.reduce<number>((n, r, i) => n + r! * pieces[i]!.quantity / g.quantity!, 0) * 100;
          if (typeof row.buy_return_pct === "number" && typeof row.buy_fund_return_pct === "number") row.buy_excess_pp = row.buy_return_pct - row.buy_fund_return_pct;
        }
      } else if (g.side === "SELL") {
        const matched = sales.get(g) ?? [];
        if ((!unknown.has(g) || ageSource.get(g) === "IBKR closed lots") && matched.length) {
          row.holding_source = ageSource.get(g) ?? "oldest-first matching";
          row.holding_days = matched.reduce((n, p) => n + p.quantity * days(p.start, g.date), 0) / g.quantity!;
          row.holding_min_days = Math.min(...matched.map(p => days(p.start, g.date))); row.holding_max_days = Math.max(...matched.map(p => days(p.start, g.date))); row.holding_status = "sold";
        }
        for (const n of [30, 90]) {
          const target = addDays(g.date, n); row[`sale_${n}_target_day`] = target;
          if (target > input.asOf) { issues.push(`${n}-day sale window unfinished`); continue; }
          const end = horizonPrice(input.benchmark.bars, target), own = end && exact(bars, end.date);
          if (end) row[`sale_${n}_price_day`] = end.date;
          const start = exact(bars, g.date);
          const sameBasis = start && own && start.adjustment === own.adjustment;
          const exit = sameBasis ? basePrice(g.account, start) : null, future = sameBasis ? basePrice(g.account, own) : null;
          const ref = end ? benchmarkReturn(g.account, g.date, end.date) : null;
          if (positive(exit) && future !== null) row[`sale_${n}_return_pct`] = (future / exit - 1) * 100;
          if (ref !== null) row[`sale_${n}_fund_return_pct`] = ref * 100;
          if (typeof row[`sale_${n}_return_pct`] === "number" && typeof row[`sale_${n}_fund_return_pct`] === "number") row[`sale_${n}_excess_pp`] = (row[`sale_${n}_return_pct`] as number) - (row[`sale_${n}_fund_return_pct`] as number);
        }
      }
    }
    row.holding_band = band(row.holding_days as number | null);
    if (g.assetClass === "STK" && (g.side === "BUY" ? row.buy_excess_pp === null : row.sale_30_excess_pp === null || row.sale_90_excess_pp === null)) issues.push("Matched fund/asset price, trade-record FX or complete FIFO result missing; see definitions");
    row.gaps = issues.length ? issues.join("; ") : null;
    for (const k of Object.keys(row)) if (typeof row[k] === "number") row[k] = round(row[k] as number);
    rows.push(row);
  }
  const stats = (rs: DecisionRow[]) => {
    const bs = rs.filter(r => r.side === "BUY"), ss = rs.filter(r => r.side === "SELL");
    return { count: rs.length, buys: bs.length, sales: ss.length, medianHoldingDays: median(rs.flatMap(r => typeof r.holding_days === "number" ? [r.holding_days] : [])),
      buy: statsMetric(bs, "buy_excess_pp", 1), sale30: statsMetric(ss, "sale_30_excess_pp", -1), sale90: statsMetric(ss, "sale_90_excess_pp", -1) };
  };
  const statsMetric = (rs: DecisionRow[], field: string, sign: number) => {
    const xs = rs.flatMap(r => typeof r[field] === "number" ? [r[field] as number] : []);
    return { observed: xs.length, missing: rs.length - xs.length, medianExcessPp: median(xs), hitRatePct: xs.length ? xs.filter(x => x * sign > 0).length / xs.length * 100 : null, flat: xs.filter(x => x === 0).length };
  };
  const bucket = (values: string[], select: (r: DecisionRow, v: string) => boolean) => Object.fromEntries(values.map(v => [v, stats(rows.filter(r => select(r, v)))]));
  return { rows, summary: { requestedFrom: input.from, asOf: input.asOf, statementThrough: input.coveredThrough, firstDecision: rows[0]?.day ?? null, lastDecision: rows.at(-1)?.day ?? null,
    benchmark: { symbol: input.benchmark.symbol, currency: input.benchmark.currency, evidence: input.benchmark.evidence }, baseCurrency: input.baseCurrency,
    all: stats(rows), classification: bucket(["core", "speculative"], (r, v) => r.classification === v),
    buysBefore: bucket(["run-up", "drop", "neither", "missing"], (r, v) => r.side === "BUY" && r.pre_bucket === v),
    salesAfterDrops: stats(rows.filter(r => r.side === "SELL" && r.pre_bucket === "drop")),
    holdingBands: bucket(["0–5 days", "6–30 days", "31–90 days", "91–365 days", "366+ days", "missing"], (r, v) => r.holding_band === v),
    missingByField: Object.fromEntries(Object.keys(rows[0] ?? {}).map(k => [k, rows.filter(r => r[k] === null).length])) } };
}

export function csv(rows: DecisionRow[]) {
  const columns = Object.keys(rows[0] ?? {}), quote = (v: Cell) => v === null ? "" : `"${String(v).replaceAll('"', '""')}"`;
  return columns.join(",") + "\n" + rows.map(r => columns.map(k => quote(r[k] ?? null)).join(",")).join("\n") + "\n";
}

if (import.meta.main) await run();

async function run() {
  // Imports are deferred so synthetic tests never read the private installation or call providers.
  const { config } = await import("../src/config");
  const { flexTrades, flexPositions, parseFlexWealth, flexWealth, validFlexStatement } = await import("../src/data/flex");
  const { historyBars, savedPageHistory } = await import("../src/data/bars");
  const { savedAccountReadings } = await import("../src/data/account-readings");
  const { expectedHistorySessions } = await import("../src/data/volume");
  const cfg = config(), args = process.argv.slice(2), value = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const from = value("--from") ?? "2020-01-01", asOf = value("--as-of") ?? new Date().toLocaleDateString("en-CA", { timeZone: deskTimeZone() });
  for (const date of [from, asOf]) if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date) throw new Error("Use valid YYYY-MM-DD dates.");
  const output = resolve(value("--out") ?? join(homedir(), ".local/share/oml-desk-proof", `${asOf}-trading-record-pack`));
  const record = flexTrades(""); if (!record) throw new Error("Merged trade record unavailable.");
  const { loadLabelsForRead } = await import("../src/store-readers");
  const account = flexPositions(), trades = record.trades;
  const identities = [...new Map(trades.filter(t => t.assetClass === "STK").map(t => [t.symbol, t])).values()];
  const benchmarkCandidates = identities.filter(t => /nasdaq[ -]?100/i.test(t.description));
  const configuredNasdaq = cfg.wealth?.comparators?.nasdaq?.symbol;
  const configuredBenchmark = configuredNasdaq ? benchmarkCandidates.filter(t => t.symbol === configuredNasdaq) : [];
  const requested = value("--benchmark");
  const chosen = requested ? benchmarkCandidates.find(t => t.symbol === requested)
    : configuredBenchmark.length === 1 ? configuredBenchmark[0]
    : benchmarkCandidates.length === 1 ? benchmarkCandidates[0] : undefined;
  if (!chosen) throw new Error("Nasdaq 100 fund ambiguous or missing. Ask the owner; rerun with --benchmark after clarification.");
  const sameFund = benchmarkCandidates.filter(t => t.symbol === chosen.symbol || t.conId && t.conId === chosen.conId);
  const baseCurrency = account?.baseCurrency;
  if (!baseCurrency) throw new Error("Base currency unavailable in the account statement.");
  const labels: Record<string, Label> = {};
  const plansFile = join(cfg.dataDir, "standing-plans.json");
  const plans = existsSync(plansFile) ? JSON.parse(readFileSync(plansFile, "utf8")) : [];
  const bitcoinProducts: { symbol: string; conId?: number }[] = plans.filter((p: any) => /bitcoin/i.test(p.name ?? "")).flatMap((p: any) => p.instruments ?? []);
  const bitcoinIdentities = new Set(identities.filter(t => bitcoinProducts.some(i => i.symbol === t.symbol || i.conId && i.conId === t.conId)).map(instrument));
  const agreementLabels = loadLabelsForRead(undefined, cfg.dataDir).labels;
  for (const t of identities) {
    const lbl = agreementLabels.find(l => l.symbol === t.symbol);
    if (lbl?.label === "core") labels[t.symbol] = { label: "core", source: "agreements.json: label explicitly core" };
    else if (lbl?.label === "trade") labels[t.symbol] = { label: "speculative", source: "agreements.json: label explicitly trade" };
    else if (BROAD_INDEX_FUND.test(t.description.replaceAll("&amp;", "&"))) labels[t.symbol] = { label: "core", source: "default: broad index fund, from broker instrument description" };
    else if (bitcoinIdentities.has(instrument(t))) labels[t.symbol] = { label: "core", source: "default: bitcoin standing-plan product or identical broker contract, standing-plans.json and trade record" };
  }
  const prices: Record<string, Price[]> = {}, retrieval: { symbol: string; status: string }[] = [];
  const priceCache = join(cfg.dataDir, "cache/trading-record-pack");
  const priceCacheFile = (symbol: string) => join(priceCache, encodeURIComponent(symbol) + ".json");
  const fetchFrom = addDays(from, -50), fetchThrough = addDays(asOf, -1);
  const usSessions = expectedHistorySessions(historyBars(cfg.benchmark).map(b => b.date), fetchThrough, fetchFrom);
  const expectedSessions = Object.fromEntries(identities.filter(t => t.currency === "USD" && !bitcoinIdentities.has(instrument(t)) && !EUROPEAN_PRODUCT.test(t.description)).map(t => [t.symbol, usSessions]));
  // First read every saved history. Normal provider paths are used only for missing coverage.
  const symbols = [chosen.symbol, ...identities.map(t => t.symbol)].filter((s, i, xs) => xs.indexOf(s) === i);
  for (const symbol of symbols) {
    const scope = savedPageHistory(symbol), t = identities.find(t => t.symbol === symbol)!;
    const currency = scope.currency ?? scope.contract?.currency;
    prices[symbol] = historyBars(symbol).filter(b => b.date <= asOf && (!b.provenance?.currency || b.provenance.currency === t.currency) && (!currency || currency === t.currency))
      .map(b => ({ date: b.date, close: b.close, currency: b.provenance?.currency ?? currency ?? t.currency, source: b.provenance?.source ?? "saved history", adjustment: b.provenance?.adjustment }));
    if (existsSync(priceCacheFile(symbol))) {
      const cached: Price[] = JSON.parse(readFileSync(priceCacheFile(symbol), "utf8"));
      const dates = new Set(prices[symbol]!.map(p => p.date));
      prices[symbol] = [...prices[symbol]!, ...cached.filter(p => p.date <= asOf && p.currency === t.currency && positive(p.close) && !dates.has(p.date))].sort((a, b) => a.date.localeCompare(b.date));
    }
  }
  if (!args.includes("--saved-only")) {
    // The standard serial broker path accepts native contract identities for foreign funds. The USD
    // fallback never receives foreign tickers, which could resolve to unrelated US securities.
    let broker: Awaited<ReturnType<typeof import("../src/data/ibkr-bars").openIbkrBars>> | undefined;
    const { openIbkrBars } = await import("../src/data/ibkr-bars");
    const { marketDataDailyCloses } = await import("../src/data/marketdata");
    let brokerAttempted = false;
    try {
      for (const symbol of symbols) {
        const t = identities.find(t => t.symbol === symbol)!;
        const alias = identities.find(other => other.symbol !== symbol && t.conId && other.conId === t.conId && other.currency === t.currency && prices[other.symbol]?.length);
        if (!prices[symbol]!.length && alias) prices[symbol] = prices[alias.symbol]!;
        const current = prices[symbol]!;
        if (current.length && current[0]!.date <= fetchFrom && current.at(-1)!.date >= fetchThrough) continue;
        let incoming: Price[] = [];
        const nativeOnly = t.currency !== "USD" || symbol === chosen.symbol || bitcoinIdentities.has(instrument(t)) || EUROPEAN_PRODUCT.test(t.description);
        if (!brokerAttempted) { brokerAttempted = true; try { broker = await openIbkrBars(); } catch { retrieval.push({ symbol, status: "Native-contract broker history unavailable" }); } }
        if (broker && !broker.unavailable) try {
          const result = await broker.daily(symbol, fetchFrom, fetchThrough, { conId: t.conId, symbol, currency: t.currency, secType: "STK" as any, exchange: "SMART" });
          incoming = result.map(b => ({ date: b.date, close: b.close, currency: t.currency, source: "ibkr-tws-historical-bars: native contract", adjustment: "broker TRADES price basis; dividends unadjusted" }));
        } catch { retrieval.push({ symbol, status: "Native-contract history request failed" }); }
        else retrieval.push({ symbol, status: "Native-contract history unavailable" });
        if (!incoming.length && !nativeOnly) {
          try { incoming = (await marketDataDailyCloses(symbol, fetchFrom, fetchThrough)).map(b => ({ date: b.date, close: b.close, currency: "USD", source: b.source ?? "marketdata-app", adjustment: b.provenance.adjustment })); }
          catch { retrieval.push({ symbol, status: "Normal daily-price path unavailable, including provider/budget refusal" }); }
        }
        // Preserve saved evidence. Incoming rows only fill absent days; no price-basis repairs.
        const dates = new Set(current.map(b => b.date));
        prices[symbol] = [...current, ...incoming.filter(b => positive(b.close) && !dates.has(b.date))].sort((a, b) => a.date.localeCompare(b.date));
        if (incoming.length) {
          mkdirSync(priceCache, { recursive: true, mode: 0o700 });
          writeFileSync(priceCacheFile(symbol), JSON.stringify(prices[symbol]), { mode: 0o600 }); chmodSync(priceCacheFile(symbol), 0o600);
        }
      }
    } finally { broker?.close(); }
  }
  // A ticker alias is usable only with identical broker contract identity and currency.
  for (const alias of sameFund) if (!prices[chosen.symbol]!.length && prices[alias.symbol]?.length && alias.currency === chosen.currency) prices[chosen.symbol] = prices[alias.symbol]!;
  const nav: Nav[] = [];
  const wealth = flexWealth();
  const historyDir = join(cfg.dataDir, "flex/history");
  if (existsSync(historyDir)) for (const name of readdirSync(historyDir).filter(n => /^trades-.*\.xml$/.test(n))) {
    const xml = readFileSync(join(historyDir, name), "utf8");
    if (!validFlexStatement(xml)) continue;
    const parsed = parseFlexWealth(xml);
    const sourcePath = publicFlexPath(`history/${name}`, [record.account ?? "", parsed?.account ?? "", ...trades.map(t => t.account ?? "")]);
    if (record.ignoredFiles?.some(f => f.path === sourcePath)) continue;
    if (parsed && trades.some(t => t.account === parsed.account)) wealth.push(parsed);
  }
  for (const n of record.navRows ?? []) nav.push({ account: n.account, date: n.date, value: n.value, currency: n.currency, source: n.source });
  for (const w of wealth) for (const n of w.dailyNav ?? (w.nav === undefined ? [] : [{ date: w.date, nav: w.nav }])) nav.push({ account: w.account, date: n.date, value: n.nav, currency: w.currency, source: "Native Flex equity summary" });
  const readings = [...new Set(trades.map(t => t.account).filter((s): s is string => !!s))].flatMap(a => savedAccountReadings(a));
  const marks: Mark[] = [];
  for (const s of readings) {
    const date = new Date(s.fetchedAt).toLocaleDateString("en-CA", { timeZone: deskTimeZone() });
    if (s.account && s.netLiquidationAvailable !== false) nav.push({ account: s.account, date, value: s.netLiquidation, currency: s.baseCurrency, source: "Saved broker account reading" });
    if (date !== asOf) continue;
    for (const p of s.positions.filter(p => p.secType === "STK")) marks.unshift({ account: s.account!, instrument: p.conId ? `contract:${p.conId}` : `STK:${p.symbol}:${p.currency}`, date, price: p.marketPrice, currency: p.currency, quantity: p.quantity, source: "Same-day saved broker account mark" });
  }
  const pack = buildTradingPack({ trades, closedLots: record.closedLots, corporateActions: record.corporateActions, transfers: record.transfers, accountCoverage: record.accountCoverage, from, asOf, coveredThrough: record.coveredUntil, baseCurrency, currentAccount: account?.account,
    benchmark: { symbol: chosen.symbol, currency: chosen.currency, evidence: "Configured Nasdaq 100 comparator, broker description and same-contract ticker aliases", bars: prices[chosen.symbol]! }, prices, nav, labels, marks, expectedSessions, gaps: record.coverageGaps });
  const coverage = { statementFrom: record.coveredFrom, statementThrough: record.coveredUntil, gaps: record.coverageGaps ?? [], ignoredFiles: record.ignoredFiles ?? [], mergeError: record.mergeError ?? null,
    accounts: [...new Set(pack.rows.map(r => r.account))], executions: trades.length, decisionCount: pack.rows.length, retrieval,
    priceCoverage: Object.fromEntries(symbols.map(s => [s, { from: prices[s]![0]?.date ?? null, through: prices[s]!.at(-1)?.date ?? null, bars: prices[s]!.length }])) };
  mkdirSync(output, { recursive: true, mode: 0o700 });
  if (!lstatSync(output).isDirectory() || lstatSync(output).isSymbolicLink()) throw new Error("Private output must be a real directory.");
  chmodSync(output, 0o700);
  const save = (name: string, text: string) => {
    const file = join(output, name), temp = join(output, `.${name}.${crypto.randomUUID()}.tmp`);
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  };
  save("decisions.csv", csv(pack.rows));
  save("summary.json", JSON.stringify({ ...pack.summary, coverage }, null, 2) + "\n");
  save("definitions.md", definitions(pack.rows, { from, asOf, record, coverage, benchmark: chosen.symbol, baseCurrency, labels }));
  console.log(JSON.stringify({ output, files: ["decisions.csv", "summary.json", "definitions.md"], firstDecision: pack.summary.firstDecision, lastDecision: pack.summary.lastDecision, decisions: pack.rows.length }));
}

function definitions(rows: DecisionRow[], context: any) {
  const meaning: Record<string, string> = {
    day: "Broker trading day of the decision.", side: "BUY or SELL, as reported.", symbol: "Native execution ticker; aliases remain distinct decisions.", account: "Current means the retained account-statement identity. Other included identities use their private predecessor labels; full account IDs are omitted. Missing means the identity is absent.",
    asset_class: "Native broker asset class. Non-share decisions remain in the export with inapplicable share analyses missing.", quantity: "Sum of execution quantities, without a money value.", quantity_unit: "Shares or fund units for stocks, contracts for options, and native units otherwise.", currency: "Execution currency.", base_currency: "Account base currency used for outcomes.", executions: "Number of raw executions in this decision.",
    size_pct_portfolio: "Gross traded share value in base currency divided by the nearest earlier or same-day native account value, no more than three calendar days earlier, times 100. Options and currency trades have no comparable share size here. It is turnover, not remaining portfolio weight.",
    portfolio_value_date: "Date of the native portfolio value used for size. A same-day value can be after execution.", portfolio_value_source: "Origin of that native portfolio value. Dated Change in NAV starting/ending values are eligible native endpoints; an annual value is never interpolated across the year. No reconstructed or current value is backfilled into history.", classification: "Core or speculative under the current agreements store, applied retrospectively; it is not evidence of what the owner called it on the decision date.", classification_source: "agreements.json label when it explicitly says core or trade, otherwise a named default. Conviction and new-money are not silently translated to core.",
    holding_source: "IBKR closed lots uses broker-reported opening dates when the lots cover the full sale quantity. Otherwise oldest-first matching is used; recorded transfers retain original buy dates. Transfers without an identified counterpart do not join inventories.", holding_days: "Quantity-weighted age in calendar days. A buy uses each FIFO disposal or a reconciled same-day open mark; a sale uses the opening dates of its sold FIFO lots. Incomplete lot histories remain missing.", holding_min_days: "Shortest matched lot age in calendar days, requiring complete holding coverage.", holding_max_days: "Longest matched lot age in calendar days, requiring complete holding coverage.", holding_band: "Quantity-weighted holding age bucket: 0–5, 6–30, 31–90, 91–365 or 366+ calendar days. Decimal ages use the upper bounds 5, 30, 90 and 365.", holding_status: "Closed, partly open, open, sold or missing from reconstructed FIFO; an open label is not by itself proof of today's account quantity.", sold_quantity: "Original-buy share units matched to later sales, before any recorded split ratio.", open_quantity: "Unmatched original-buy share units at the merged record boundary, before recorded splits; they may be unverified today.",
    buy_return_pct: "Gross base-currency proceeds from matched FIFO shares plus reconciled open marks, divided by the buy's gross base-currency cost, minus one, times 100. Fees, dividends and tax are excluded.", buy_fund_return_pct: "Fund price return over exactly the same buy and each exit/mark day, weighted by the shares in each piece. Accumulated fund distributions are embedded in its price.", buy_excess_pp: "Buy return minus fund return, in percentage points. Positive means the shares beat the fund.", buy_last_exit_or_mark_day: "Latest endpoint among a buy's matched sale dates or today's verified open mark.",
    pre_bucket: "Run-up means at least +10% over the preceding 20 observed trading intervals; drop means −10% or worse; neither is between them. Missing is a fourth, explicit bucket.", pre_end_day: "Last saved or fetched completed close strictly before the decision, at most four calendar days earlier.", price_source: "Distinct observed history sources used for the symbol.", price_adjustment: "Price adjustment descriptions retained from the sources. Unknown remains unknown.", gaps: "Reasons an analysis is missing or unsupported for this decision. Blank means no additional row issue was recorded, not a guarantee of complete lifetime records.",
    pre_calendar_basis: "US share windows must match independent sessions from the configured market history plus the desk's published 2026–2028 calendar. Earlier US dates depend on the independent observed session history. Foreign venue windows count observed closes and explicitly retain the unavailable independent calendar; no foreign holiday schedule is invented.",
  };
  for (const n of [5, 20]) {
    meaning[`pre_${n}_return_pct`] = `Local-currency price return over ${n} consecutive observed close-to-close trading intervals ending before the decision. It needs ${n + 1} closes. No gap greater than four calendar days is allowed. Foreign trading calendars and isolated missing weekday bars cannot always be certified.`;
    meaning[`pre_${n}_start_day`] = `First close used for the preceding ${n}-interval return.`;
    meaning[`pre_${n}_largest_move_pct`] = `Signed close-to-close move with the largest absolute magnitude within that ${n}-interval window; ties use the earliest observation.`;
    meaning[`pre_${n}_largest_move_day`] = "Date of the ending close of that largest single-day move.";
  }
  for (const n of [30, 90]) {
    meaning[`sale_${n}_target_day`] = `Sale day plus ${n} calendar days. Unfinished windows remain missing.`;
    meaning[`sale_${n}_price_day`] = "Target weekday, or Friday when the target is Saturday or Sunday. Both the fund and shares need a close on that exact date. A missing weekday or holiday remains missing because no native venue calendar is inferred.";
    meaning[`sale_${n}_return_pct`] = "What the sold instrument subsequently returned from the sale-day close to the matched future close, in base currency. Both prices must have the same adjustment basis. This excludes the sale's intraday execution difference, fees, dividends and tax.";
    meaning[`sale_${n}_fund_return_pct`] = "Fund price return between the sale day close and that same future endpoint, in base currency.";
    meaning[`sale_${n}_excess_pp`] = "Subsequent share return minus fund return. Negative means selling into the fund helped; positive means keeping the shares would have beaten the fund.";
  }
  const missing = (field: string, selected = rows) => selected.filter(r => r[field] === null).length;
  const coverageText = `
## Coverage and gaps

The merged statement reports ${context.record.coveredFrom} through ${context.record.coveredUntil}. Its internal reporting gaps are ${(context.record.coverageGaps ?? []).map((g: any) => `${g.from} through ${g.to}`).join("; ") || "none reported"}. The period after ${context.record.coveredUntil} through ${context.asOf} is outside the trade record. A newer account mark does not add missing trade decisions to that period. Included account categories are ${context.coverage.accounts.join(", ")}; no old-account coverage is inferred.

These are data-coverage counts, without an interpretation of performance.

| Field or analysis | Missing decisions |
|---|---:|
| Historical portfolio size | ${missing("size_pct_portfolio")} |
| Complete holding age | ${missing("holding_days")} |
| Prior 5-session return | ${missing("pre_5_return_pct")} |
| Prior 20-session return | ${missing("pre_20_return_pct")} |
| Buy comparison with the fund | ${missing("buy_excess_pp", rows.filter(r => r.side === "BUY"))} |
| Sale comparison at 30 calendar days | ${missing("sale_30_excess_pp", rows.filter(r => r.side === "SELL"))} |
| Sale comparison at 90 calendar days | ${missing("sale_90_excess_pp", rows.filter(r => r.side === "SELL"))} |

Symbols without any usable saved or fetched closing history: ${Object.entries(context.coverage.priceCoverage as Record<string, { bars: number }>).filter(([, v]) => !v.bars).map(([symbol]) => symbol).join(", ") || "none"}. Per-symbol coverage dates and all failed retrievals are retained in summary.json. Non-share rows are included in these missing counts when the share analysis is inapplicable. Exact endpoint FX can still be missing when closing prices exist.
`;
  return `# Private trading record data pack\n\nThis is descriptive data and definitions, without findings or a recommendation. Requested decisions start ${context.from}. The run is as of ${context.asOf}. Decisions actually present run from ${rows[0]?.day ?? "missing"} to ${rows.at(-1)?.day ?? "missing"}; the merged statement ends ${context.record.coveredUntil}. There are ${rows.length} decisions. The benchmark is ${context.benchmark}, in ${context.baseCurrency} base-currency comparisons.\n\n## Scope and reruns\n\nThe script reads the scoreboard's merged Flex reader and calls its daily decision aggregator: one symbol, one side, one trading day, with native asset class retained. Accounts are isolated before aggregation. FIFO inventories are joined only by an explicit recorded transfer from a listed predecessor to the current account. All available earlier trades are loaded for lot ages, even when the exported decision date is later. FIFO matches broker contract identity where supplied, preserving ticker changes without inventing aliases. Shorts, options and currency trades are kept as rows but do not acquire guessed share outcomes.\n\nIncluded account categories: ${context.coverage.accounts.join(", ")}. The old account is not claimed unless returned by the merged reader. The reader accepts only the current account and its private predecessor allowlist; unrelated identities are ignored. Recorded position transfers keep their original buy dates; explicit forward/reverse splits adjust remaining lot quantities and exit/mark prices on their effective date. Unsupported split ratios leave affected outcomes missing. Other corporate-action share adjustments or other brokers are not invented. Unmatched sales invalidate affected FIFO outcomes. Matched lot outcomes remain conditional on the source containing the relevant opening inventory and share adjustments.\n\nSaved bars are read first; missing coverage uses native-contract broker history for foreign instruments and the desk's budget-enforced daily-price provider for US instruments. Native-contract broker requests are serialized with the desk's normal spacing and per-request timeout. Failed or budget-refused retrieval remains missing. The export never substitutes a US Nasdaq proxy for the owner's fund. Price coverage, retrieval failures, ignored source files and reporting gaps are in summary.json. Sources can have split adjustments; no unverified split conversion between raw executions and historical prices is performed. Comparisons involving different split bases are not certified total returns.\n\nRun unchanged with bun scripts/trading-record-pack.ts. Optional --from, --as-of, --out and --benchmark select the boundary, observation day, private output directory or a clarified fund ticker; --saved-only prohibits provider reads. The defaults derive today's local date and a private dated output path. Output directory permissions are 700 and all three output files are 600.\n\n## Return and missing-data rules\n\nReturns are price returns, not account returns, tax returns or reinvested total returns. The fund and stock use exactly matched start and end dates; buy and matched disposal executions use their actual volume-weighted prices. Sale follow-through uses sale-day and endpoint closes on the same adjustment basis to avoid mixing an unadjusted execution price with split-adjusted history. Exit/mark components of a buy are weighted by share count. A sale outcome assumes a switch to the fund at its sale-day close, not an execution the owner actually made. There is no stop or subsequent trading simulation.\n\nExecution values use each execution's native fxRateToBase. Historical closing-price conversions use only exchange rates in that account's trade record on the exact endpoint day: the arithmetic mean of that currency's reported execution rates that day. This is an observed execution-day conversion, not a certified closing FX fixing. A base-currency price needs no FX rate. There is no interpolation, nearest-day FX substitution or use of current FX. Endpoint FX absent from the record makes that return missing. Pre-decision price momentum is local-currency to describe the symbol's market move.\n\nIBKR closed-lot opening dates take priority for sale holding ages when they cover the full sale quantity; otherwise oldest-first matching is used and labeled in holding_source. Known original lots move across an identified predecessor-to-current transfer without a sale or a new buy. A transfer on a trading day is processed before that day’s executions because intraday ordering is unavailable; missing source inventory stays incomplete. FIFO processes buys before sales on a common date because the reader supplies dates without intraday ordering. Older dates always come first. Same-day execution allocation cannot be certified for short/cover sequences. Open FIFO shares receive today's duration and outcome only when a same-day saved broker quantity reconciles to all remaining FIFO shares for that account and instrument, and a same-day mark is available. A stale price is never called today's mark. Missing statements after the reporting boundary mean today's open inventory may not reconcile.\n\nAn empty CSV cell or JSON null means missing or inapplicable. It never means zero. The CSV contains share/contract quantities, dates, percentages and sources; it contains no money values, execution prices, NAV amounts or account IDs.\n\n## Fields\n\n${Object.keys(rows[0] ?? meaning).map(k => `- **${k}:** ${meaning[k] ?? "Definition unavailable."}`).join("\n")}\n\n## Summary definitions\n\nEach bucket counts decisions equally, not shares or portfolio size. Core and speculative buckets contain all sides and asset classes; their buy and sale outcome sections include only observed outcomes. Buy momentum buckets contain buys only. Sales after drops means sales with a pre-decision 20-interval return of −10% or worse. Holding bands use the weighted age, and missing is retained. The partitions are separate views and must not be added together.\n\nCount is all decisions in a bucket; buys and sales are side counts. Median holding days excludes missing ages. Each outcome reports observed, missing, median excess percentage points, flat count and hit rate. A buy hit is excess strictly above zero. A sale hit is subsequent share excess strictly below zero: the fund then did better. Flat is counted in the hit-rate denominator as a non-hit. Missing is excluded from that denominator and is explicitly counted. The 30- and 90-day sale horizons have separate denominators. Missing-by-field counts literal null CSV cells; string labels such as missing are counted in their named buckets.\n\n## Label sources\n\n${Object.entries(context.labels as Record<string, Label>).map(([symbol, label]) => `- ${symbol}: ${label.label}. ${label.source}.`).join("\n")}\n\nAll other symbols use the speculative default shown in their row. Labels reflect the current Book, not a reconstructed historical classification.\n` + coverageText;
}

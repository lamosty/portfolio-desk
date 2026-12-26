import type { FlexCorporateAction, FlexCoverageGap, FlexTrade, FlexTransfer } from "../data/flex";

const DUST = 1e-8;
const DAY_MS = 864e5;
const MAX_VALUE_AGE_DAYS = 31;
const ASSETS = ["STK", "OPT"] as const;
type Asset = typeof ASSETS[number];
export type OpeningValue = { account: string; date: string; currency: string; value: number };
type Position = { symbol: string; asset: Asset; opened: string; closed: string; holdingDays: number;
  result: "win" | "loss" | "flat" | "unavailable"; returnOnCostPct: number | null;
  portfolioPoints: number | null; portfolioValueDate: string | null };
type QuantityEvent =
  | { kind: "split"; date: string; ratio?: number }
  | { kind: "transfer"; date: string; quantity?: number }
  | { kind: "fill"; date: string; trade: FlexTrade };
type CostBasis = { value: number; currency: string };
type Episode = { opened: string; quantity: number; trusted: boolean; pnl: number | null; currency?: string; cost: CostBasis | null };
type Instrument = { account?: string; assetClass: string; conId?: number; symbol: string; currency: string };
export const playInstrumentKey = (row: Instrument) => JSON.stringify([row.account, row.assetClass, row.currency, row.conId || row.symbol]);

function fillCost(trade: FlexTrade, quantity: number, currency: string | undefined): CostBasis | null {
  const multiplier = trade.assetClass === "OPT" ? trade.multiplier : 1;
  const rate = trade.currency === currency ? 1 : trade.fxRateToBase;
  if (!currency || !multiplier || multiplier <= 0 || !rate || rate <= 0) return null;
  const value = Math.abs(quantity) * trade.price * multiplier * rate;
  return Number.isFinite(value) && value >= 0 ? { value, currency } : null;
}

function newEpisode(trade: FlexTrade, quantity: number, trusted: boolean, currency: string | undefined): Episode {
  return { opened: trade.date, quantity, trusted, pnl: 0, cost: fillCost(trade, quantity, currency) };
}

function summarize(positions: Position[]) {
  const wins = positions.filter(p => p.result === "win"), losses = positions.filter(p => p.result === "loss");
  const flats = positions.filter(p => p.result === "flat").length;
  const points = (rows: Position[]) => rows.flatMap(p => p.portfolioPoints === null ? [] : [p.portfolioPoints]);
  const winPoints = points(wins), lossPoints = points(losses), allPoints = points(positions);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const average = (values: number[]) => values.length ? sum(values) / values.length : null;
  const ratio = (win: number | null, loss: number | null) => win !== null && loss !== null ? win / Math.abs(loss) : null;
  const averageWinPoints = average(winPoints), averageLossPoints = average(lossPoints);
  const returns = (rows: Position[]) => rows.flatMap(p => p.returnOnCostPct === null ? [] : [p.returnOnCostPct]);
  const winReturns = returns(wins), lossReturns = returns(losses), withCost = returns(positions).length;
  const averageWinPct = average(winReturns), averageLossPct = average(lossReturns);
  const withResult = wins.length + losses.length + flats;
  return { count: positions.length, withResult, wins: wins.length, losses: losses.length, flats,
    hitRatePct: withResult ? 100 * wins.length / withResult : null,
    withCost, winsWithCost: winReturns.length, lossesWithCost: lossReturns.length, averageWinPct, averageLossPct,
    costWinLossRatio: ratio(averageWinPct, averageLossPct), costThin: withCost < 50,
    withPoints: allPoints.length, winsWithPoints: winPoints.length, lossesWithPoints: lossPoints.length,
    withExactPortfolioValue: positions.filter(p => p.portfolioValueDate === p.opened).length,
    averageWinPoints, averageLossPoints, winLossRatio: ratio(averageWinPoints, averageLossPoints),
    sumPoints: allPoints.length ? sum(allPoints) : null, thin: allPoints.length < 50 };
}

export function playRecord(trades: readonly FlexTrade[], openingValues: readonly OpeningValue[], options: {
  since: string; dealDay: string;
  transfers?: readonly FlexTransfer[]; splits?: readonly FlexCorporateAction[];
  gapsByAccount?: ReadonlyMap<string, readonly FlexCoverageGap[]>; baseByAccount?: ReadonlyMap<string, string>;
}) {
  const { since, dealDay } = options;
  const nav = new Map<string, Map<string, number | null>>();
  for (const { account, date, currency, value } of openingValues) {
    if (!Number.isFinite(value) || value <= 0) continue;
    const key = JSON.stringify([account, currency]), values = nav.get(key) ?? new Map();
    const existing = values.get(date);
    values.set(date, existing === undefined || existing === value ? value : null);
    nav.set(key, values);
  }
  const datedValues = new Map([...nav].map(([key, values]) => [key, [...values].filter((row): row is [string, number] => row[1] !== null)
    .sort(([a], [b]) => a.localeCompare(b))]));

  const groups = new Map<string, QuantityEvent[]>();
  for (const trade of trades) {
    if (!trade.account || trade.modelScoped || !ASSETS.some(asset => asset === trade.assetClass)) continue;
    const key = playInstrumentKey(trade), events = groups.get(key) ?? [];
    events.push({ kind: "fill", date: trade.date, trade });
    groups.set(key, events);
  }
  for (const transfer of options.transfers ?? []) {
    const quantity = transfer.direction === "UNKNOWN" || !transfer.quantity ? undefined
      : transfer.direction === "IN" ? transfer.quantity : -transfer.quantity;
    groups.get(playInstrumentKey(transfer))?.push({ kind: "transfer", date: transfer.date, quantity });
  }
  const seenSplits = new Set<string>();
  for (const split of options.splits ?? []) {
    const key = playInstrumentKey(split), duplicate = JSON.stringify([key, split.date, split.ratio]);
    if (seenSplits.has(duplicate)) continue;
    seenSplits.add(duplicate);
    groups.get(key)?.push({ kind: "split", date: split.date, ratio: split.ratio });
  }

  const order = { split: 0, transfer: 1, fill: 2 };
  const positions: Position[] = [];
  let unmatchedCloses = 0, excludedClosures = 0;
  for (const events of groups.values()) {
    events.sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind]
      || (a.kind === "fill" && b.kind === "fill" ? (a.trade.time ?? "").localeCompare(b.trade.time ?? "") : 0));
    const dayFills = new Map<string, FlexTrade[]>();
    for (const event of events) if (event.kind === "fill") {
      const fills = dayFills.get(event.date) ?? [];
      fills.push(event.trade);
      dayFills.set(event.date, fills);
    }
    const uncertainDays = new Set<string>();
    for (const [day, fills] of dayFills) {
      if (new Set(fills.map(t => t.side)).size < 2) continue;
      const buys = new Set(fills.filter(t => t.side === "BUY").map(t => t.time));
      if (buys.has(undefined) || fills.some(t => t.side === "SELL" && (!t.time || buys.has(t.time)))) uncertainDays.add(day);
    }

    let episode: Episode | undefined;
    for (const event of events) {
      if (event.kind === "split") {
        if (episode && event.ratio && event.ratio > 0) episode.quantity *= event.ratio;
        else if (episode) episode.trusted = false;
        continue;
      }
      if (event.kind === "transfer") {
        episode ??= { opened: event.date, quantity: 0, pnl: null, trusted: false, cost: null };
        episode.quantity += event.quantity ?? 0;
        episode.trusted = false;
        if (event.quantity !== undefined && Math.abs(episode.quantity) < DUST) {
          if (event.date >= since) excludedClosures++;
          episode = undefined;
        }
        continue;
      }

      const trade = event.trade;
      const markers = (trade.openClose ?? "").split(/[;,\s]+/);
      const opens = markers.includes("O"), closes = markers.includes("C");
      const reliable = !trade.executionIssues && !uncertainDays.has(trade.date);
      const delta = trade.side === "BUY" ? trade.quantity : -trade.quantity;
      const account = trade.account!;
      const currency = trade.fxBaseCurrency ?? options.baseByAccount?.get(account);
      if (!Number.isFinite(delta) || delta === 0) {
        if (episode) episode.trusted = false;
        continue;
      }
      if (!episode || Math.abs(episode.quantity) < DUST) {
        if (closes && trade.date >= since) unmatchedCloses++;
        if (!closes) episode = newEpisode(trade, delta, opens && reliable && episode === undefined, currency);
        continue;
      }
      episode.trusted &&= reliable;
      const closing = Math.sign(episode.quantity) !== Math.sign(delta);
      const remaining = episode.quantity + delta;
      if (!closing) {
        if (closes) episode.trusted = false;
        const cost = fillCost(trade, delta, currency);
        if (episode.cost && cost && episode.cost.currency === cost.currency) episode.cost.value += cost.value;
        else episode.cost = null;
        episode.quantity = remaining;
        continue;
      }

      const reverses = Math.abs(remaining) >= DUST && Math.sign(remaining) !== Math.sign(episode.quantity);
      if (episode.pnl !== null && currency && (!episode.currency || episode.currency === currency)
        && trade.realizedAvailable === true && Number.isFinite(trade.realizedBase)) {
        episode.currency = currency;
        episode.pnl += trade.realizedBase;
      } else episode.pnl = null;
      if ((opens && (!closes || !reverses)) || (reverses && (!opens || !closes))) episode.trusted = false;
      if (Math.abs(remaining) >= DUST && !reverses) {
        episode.quantity = remaining;
        continue;
      }

      if (trade.date >= since) {
        const opened = episode.opened;
        const gap = options.gapsByAccount?.get(account)?.some(g => g.from <= trade.date && g.to >= opened);
        if (!episode.trusted || gap) excludedClosures++;
        else {
          const pnl = episode.pnl;
          const portfolioValue = episode.currency && pnl !== null
            ? datedValues.get(JSON.stringify([account, episode.currency]))?.findLast(([date]) => date <= opened
              && Date.parse(opened) - Date.parse(date) <= MAX_VALUE_AGE_DAYS * DAY_MS) : undefined;
          const cost = episode.cost;
          positions.push({ symbol: trade.symbol, asset: trade.assetClass as Asset, opened, closed: trade.date,
            holdingDays: (Date.parse(trade.date) - Date.parse(opened)) / DAY_MS,
            result: pnl === null ? "unavailable" : pnl > 0 ? "win" : pnl < 0 ? "loss" : "flat",
            returnOnCostPct: pnl !== null && cost && cost.value > 0 && cost.currency === episode.currency ? 100 * pnl / cost.value : null,
            portfolioPoints: pnl !== null && portfolioValue ? 100 * pnl / portfolioValue[1] : null,
            portfolioValueDate: portfolioValue?.[0] ?? null });
        }
      }
      episode = reverses && opens && closes ? newEpisode(trade, remaining, reliable, currency) : undefined;
    }
  }

  positions.sort((a, b) => a.closed.localeCompare(b.closed) || a.opened.localeCompare(b.opened) || a.symbol.localeCompare(b.symbol));
  const byAsset = Object.fromEntries(ASSETS.map(asset => {
    const matching = positions.filter(p => p.asset === asset);
    return [asset, { all: summarize(matching), beforeDeal: summarize(matching.filter(p => p.opened < dealDay)),
      sinceDeal: summarize(matching.filter(p => p.opened >= dealDay)) }];
  }));
  return { since, dealDay, unmatchedCloses, excludedClosures, all: summarize(positions), byAsset, positions };
}

export function playRecordLine(summary: ReturnType<typeof summarize>) {
  if (!summary.withResult) return "You have no verified closed results on picks like this.";
  const win = summary.averageWinPct, loss = summary.averageLossPct;
  const averages = win !== null && loss !== null ? `, with an average return of +${win.toFixed(1)}% on wins and ${loss.toFixed(1)}% on losses` : "";
  const coverage = averages && summary.withCost !== summary.withResult ? ` (${summary.withCost} had a verified opening cost)` : "";
  return `On picks like this, ${summary.wins} of ${summary.withResult} won${averages}${coverage}.${summary.costThin ? " Small sample." : ""}`;
}

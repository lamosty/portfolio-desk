import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { SaxesParser } from "saxes";
import { config } from "../src/config";
import { withCachedData } from "../src/data/access";
import { allSymbols, historyBars, nonUSHistory, type Bar } from "../src/data/bars";
import { flexTrades, validFlexStatement, type FlexTrade } from "../src/data/flex";
import { companyEconomics, type Companyfacts } from "../src/data/fundamentals";
import { LONG_ADJUSTMENT } from "../src/data/long-bars";
import { EvidenceBudget, cachedSecEnvelope, parseEvidence, readFilingEvidence } from "../src/data/sec-evidence";
import { expectedHistorySessions } from "../src/data/volume";
import { alignExitBars, breakoutEntries, openingBuys, scoreExitSample, summarizeExitSamples,
  type ExitEntry, type ExitMarket, type ExitSample, type HoldingEvent } from "../src/calc/exit-rule-study";
import { reportedEquityEstimate } from "../src/calc/quality-screen";

const PROOF_ROOT = join(homedir(), ".local", "share", "oml-desk-proof");
// --since limits the owner's opening buys to those on or after that date; absent means the whole broker record.
const usage = "bun scripts/exit-rule-study.ts [--symbols FICX,FICY] [--owner-proof <new JSON file in the private proof folder> [--since YYYY-MM-DD]]";
const shareClasses = new Set(["COMMON", "ADR", "REIT", "PREF", "PREFERRED"]);
const fundDescription = /\b(?:ETF|ETN|ETP|UCITS|FUND|EXCHANGE[ -]TRADED)\b/i;
const splitAdjusted = (bar: Bar) => bar.provenance?.adjustment === LONG_ADJUSTMENT;

async function largeProfitable(symbol: string, bar: Bar | undefined, asOf: string, evaluatedAt: string): Promise<boolean | null> {
  const provenance = bar?.provenance;
  if (!bar || bar.date !== asOf || !splitAdjusted(bar) || provenance?.currency !== "USD"
    || provenance?.session !== "regular" || provenance.calendar === "venue_unverified" || provenance.source === "local-history-unknown") return null;
  const budget = new EvidenceBudget();
  try {
    const primary = await readFilingEvidence(symbol, budget);
    const evaluationDay = evaluatedAt.slice(0, 10);
    if (primary.filed > evaluationDay) return null;
    const marketCap = reportedEquityEstimate(primary, symbol, bar.close, asOf).value;
    if (marketCap === null) return null;
    if (marketCap < 10e9) return false;
    let data: Companyfacts, fetchedAt: string;
    if (primary.companyfacts && primary.factsFetchedAt) {
      data = primary.companyfacts; fetchedAt = primary.factsFetchedAt;
    } else {
      const envelope = await cachedSecEnvelope(`companyfacts-${primary.cik}.json`, budget);
      data = await parseEvidence(envelope.text, "json", budget); fetchedAt = envelope.fetchedAt;
    }
    if (!data?.facts || Number(data.cik) !== Number(primary.cik) || !Number.isFinite(Date.parse(fetchedAt)) || Date.parse(fetchedAt) > Date.parse(evaluatedAt)) return null;
    const economics = companyEconomics(data, { value: bar.close, currency: "USD", asOf, source: provenance.source }, evaluationDay);
    const income = economics.ttm.netIncome;
    if (income.value === null || economics.reportingCurrency !== "USD" || !economics.ttm.end || economics.ttm.end > asOf
      || new Set(income.facts.map(id => economics.evidence[id]!.concept)).size !== 1) return null;
    return income.value > 0;
  } catch { return null; }
  finally { budget.close(); }
}

const instrumentKey = (row: { account?: string; currency: string; conId?: number; symbol: string }) =>
  JSON.stringify([row.account, row.currency, row.conId || row.symbol]);
const executionKey = (account: string | undefined, transactionID: string | undefined, execId: string | undefined) =>
  transactionID || execId ? JSON.stringify([account, transactionID || execId]) : undefined;

// The merged Flex reader chooses the authoritative executions; the same local XML
// supplies subcategory and order identity, which its normalized execution omits.
function brokerMetadata() {
  const { dataDir, omlDir } = config();
  const directory = join(dataDir, "flex", "history"), rolling = join(dataDir, "flex", "trades-latest.xml");
  const paths = existsSync(directory) ? readdirSync(directory).filter(name => /^trades-.*\.xml$/.test(name)).sort().map(name => join(directory, name)) : [];
  paths.push(existsSync(rolling) ? rolling : join(omlDir, "data", "trades-latest.xml"));
  const metadata = new Map<string, { subcategory: string; order?: string }>();
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const xml = readFileSync(path, "utf8");
    if (!validFlexStatement(xml)) continue;
    let account: string | undefined;
    const parser = new SaxesParser({ xmlns: false });
    parser.on("opentag", ({ name, attributes: a }) => {
      if (name === "FlexStatement") account = a.accountId;
      if (name !== "Trade" || a.assetCategory !== "STK" || a.levelOfDetail && a.levelOfDetail !== "EXECUTION") return;
      const key = executionKey(a.accountId || account, a.transactionID, a.ibExecID);
      if (key) metadata.set(key, { subcategory: (a.subCategory ?? "").toUpperCase(), order: a.ibOrderID && a.ibOrderID !== "0" ? a.ibOrderID : undefined });
    });
    parser.write(xml).close();
  }
  return metadata;
}

// These describe observed broker openings. A simulation can shift them to a next-session open.
export function brokerStockInputs(sessions: readonly string[], since = "") {
  const record = flexTrades("0001-01-01");
  if (!record || !record.account || record.mergeError) throw new Error("Broker trade history could not be merged.");
  const metadata = brokerMetadata();
  const lookup = (trade: FlexTrade) => metadata.get(executionKey(trade.account, trade.transactionID, trade.execId) ?? "");
  const stockTrades = record.trades.filter(t => t.assetClass === "STK" && !t.modelScoped && !t.executionIssues && t.quantity > 0 && t.price > 0);
  const equities = new Set(stockTrades.filter(t => shareClasses.has(lookup(t)?.subcategory ?? "") && !fundDescription.test(t.description)).map(instrumentKey));
  const excludedProducts = new Set(stockTrades.filter(t => fundDescription.test(t.description)
    || (lookup(t)?.subcategory && !shareClasses.has(lookup(t)!.subcategory))).map(instrumentKey));
  const singleStock = (t: typeof stockTrades[number]) => equities.has(instrumentKey(t)) && !excludedProducts.has(instrumentKey(t));
  const trades = stockTrades.filter(singleStock);
  const holdings: HoldingEvent[] = trades.map(trade => ({
    key: instrumentKey(trade), symbol: trade.symbol, date: trade.date, time: trade.time, kind: "fill", side: trade.side,
    currency: trade.currency, quantity: trade.quantity, price: trade.price, order: lookup(trade)?.order, openClose: trade.openClose, brokerClose: trade.closePrice,
  }));
  for (const transfer of record.transfers ?? []) {
    const key = instrumentKey(transfer);
    if (transfer.assetClass === "STK" && equities.has(key) && !excludedProducts.has(key) && transfer.quantity && transfer.direction !== "UNKNOWN") {
      holdings.push({ key, symbol: transfer.symbol, date: transfer.date, kind: "transfer", quantity: transfer.direction === "IN" ? transfer.quantity : -transfer.quantity });
    }
  }
  const splits = new Map<string, { key: string; symbol: string; date: string; ratio?: number }>();
  for (const action of record.corporateActions ?? []) {
    const key = instrumentKey(action);
    if (equities.has(key) && !excludedProducts.has(key)) {
      splits.set(JSON.stringify([key, action.date, action.ratio]), { key, symbol: action.symbol, date: action.date, ratio: action.ratio });
    }
  }
  for (const split of splits.values()) {
    if (split.ratio) holdings.push({ key: split.key, symbol: split.symbol, date: split.date, kind: "split", quantity: split.ratio });
  }
  const openings = openingBuys(holdings).filter(buy => buy.date >= since);
  const bySymbol = new Map<string, typeof openings>();
  for (const buy of openings) {
    const group = bySymbol.get(buy.symbol) ?? [];
    group.push(buy);
    bySymbol.set(buy.symbol, group);
  }
  const inputsBySymbol = new Map<string, { bars: (Bar | undefined)[]; entries: ExitEntry[] }>();
  let unavailableBars = 0, unavailableBasis = 0;
  for (const [symbol, buys] of bySymbol) {
    const raw = historyBars(symbol);
    const bars = nonUSHistory(raw) ? raw : alignExitBars(raw, sessions);
    const indexByDate = new Map(bars.flatMap((bar, index) => bar ? [[bar.date, index] as const] : []));
    const candidates: ExitEntry[] = [];
    for (const buy of buys) {
      const index = indexByDate.get(buy.date);
      if (index === undefined) { unavailableBars++; continue; }
      const bar = bars[index]!;
      const actions = [...splits.values()].filter(split => split.key === buy.key && split.date > buy.date && split.date <= raw.at(-1)!.date);
      const divisor = actions.reduce((factor, split) => factor * (split.ratio ?? NaN), 1);
      const storedClose = buy.brokerClose ? buy.brokerClose / divisor : undefined;
      // Disagreement with the native close can indicate an unrecorded split or a wrong listing.
      if (!splitAdjusted(bar) || bar.provenance?.currency !== buy.currency || !Number.isFinite(divisor) || storedClose !== undefined
        && Math.abs(storedClose - bar.close) > Math.max(0.02, bar.close * 0.001)) { unavailableBasis++; continue; }
      candidates.push({ index, price: buy.price / divisor, benchmarkPhase: "close" });
    }
    inputsBySymbol.set(symbol, { bars: bars.map(bar => bar && splitAdjusted(bar) ? bar : undefined), entries: candidates });
  }
  const coverage = { coveredThrough: record.coveredUntil, coveredFrom: record.firstCoveredDate ?? record.coveredFrom,
    coverageGaps: (record.accountCoverage ?? [{ gaps: record.coverageGaps ?? [] }]).reduce((count, account) => count + account.gaps.length, 0),
    stockOpeningBuys: openings.length, symbolsWithOpeningBuys: bySymbol.size, unavailableBars, unavailableBasis };
  return { stockTrades: trades, record, bySymbol: inputsBySymbol, coverage };
}

function gradeBrokerBuys(market: ExitMarket, sessions: readonly string[], since?: string) {
  const { bySymbol, coverage } = brokerStockInputs(sessions, since);
  const samples = [...bySymbol].map(([symbol, { bars, entries }]) => scoreExitSample(symbol, bars,
    entries.map(({ index }) => ({ index: index + 1, benchmarkPhase: "open" })), market));
  const summary = summarizeExitSamples(samples, false);
  return { label: "Next-open simulations from actual single-stock opening buys", thin: summary.count < 50,
    since: since ?? coverage.coveredFrom ?? null, ...coverage, ...summary };
}

function ownerProofPath(value: string) {
  const parent = realpathSync(dirname(resolve(value))), root = realpathSync(PROOF_ROOT);
  const subtree = relative(root, parent);
  if (subtree === ".." || subtree.startsWith("../") || resolve(root, subtree) !== parent || !/^[a-z0-9-]+\.json$/i.test(basename(value))) {
    throw new Error("Owner results require a new JSON file within the private proof folder.");
  }
  return join(parent, basename(value));
}

function argumentsFor(args: string[]) {
  let symbols: string[] | undefined, ownerProof: string | undefined, since: string | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!value) throw new Error(usage);
    if (flag === "--symbols" && !symbols && /^[a-z0-9.-]+(,[a-z0-9.-]+)*$/i.test(value)) symbols = [...new Set(value.toUpperCase().split(","))];
    else if (flag === "--owner-proof" && !ownerProof) ownerProof = ownerProofPath(value);
    else if (flag === "--since" && !since && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)) since = value;
    else throw new Error(usage);
  }
  if (symbols && ownerProof || since && !ownerProof) throw new Error(usage);
  return { symbols, ownerProof, since };
}

export async function runExitRuleStudy(args = process.argv.slice(2)) {
  const { symbols: requested, ownerProof, since } = argumentsFor(args);
  return withCachedData(async () => {
    const benchmarkRows = historyBars("SPY"), asOf = benchmarkRows.at(-1)?.date;
    if (!asOf) throw new Error("Saved benchmark daily history is required.");
    const adjustedMap = (rows: Bar[]) => new Map(rows.filter(splitAdjusted).map(bar => [bar.date, bar]));
    const market: ExitMarket = { sp500: adjustedMap(benchmarkRows), nasdaq100: adjustedMap(historyBars("QQQ")),
      SGOV: adjustedMap(historyBars("SGOV")), BIL: adjustedMap(historyBars("BIL")) };
    if (!market.sp500.size || !market.nasdaq100.size) throw new Error("Split-adjusted benchmark history is required.");
    const sessions = expectedHistorySessions(benchmarkRows.map(bar => bar.date), asOf);
    const universe = requested ?? allSymbols(), all: ExitSample[] = [], quality: ExitSample[] = [];
    const evaluatedAt = new Date().toISOString(), coverage = { withBars: 0, withSplitAdjustedBars: 0, withBarsBefore2023: 0,
      casesBefore2023: 0, qualityUnknown: 0, qualityIneligible: 0, qualityEligible: 0 };
    let historyFrom = asOf, historyThrough = "";
    for (const member of universe) {
      const raw = historyBars(member);
      if (raw.length) {
        coverage.withBars++;
        if (raw[0]!.date < "2023-01-01") coverage.withBarsBefore2023++;
        if (raw[0]!.date < historyFrom) historyFrom = raw[0]!.date;
        if (raw.at(-1)!.date > historyThrough) historyThrough = raw.at(-1)!.date;
      }
      if (raw.some(splitAdjusted)) coverage.withSplitAdjustedBars++;
      const aligned = nonUSHistory(raw) ? raw : alignExitBars(raw, sessions);
      const bars = aligned.map(bar => bar && splitAdjusted(bar) ? bar : undefined);
      const sample = scoreExitSample(member, bars, breakoutEntries(bars), market);
      all.push(sample);
      coverage.casesBefore2023 += sample.cases.filter(entry => entry.date < "2023-01-01").length;
      const qualifies = await largeProfitable(member, raw.at(-1), asOf, evaluatedAt);
      if (qualifies === true) { quality.push(sample); coverage.qualityEligible++; }
      else if (qualifies === false) coverage.qualityIneligible++;
      else coverage.qualityUnknown++;
    }
    if (ownerProof) writeFileSync(ownerProof, JSON.stringify(gradeBrokerBuys(market, sessions, since), null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return { evaluatedAt, benchmarks: { sp500: "SPY", nasdaq100: "QQQ" }, benchmarkThrough: asOf,
      cashBars: { SGOV: market.SGOV?.size, BIL: market.BIL?.size },
      adjustment: LONG_ADJUSTMENT, universeSymbols: universe.length,
      historyFrom: coverage.withBars ? historyFrom : null, historyThrough: historyThrough || null, coverage,
      all: { label: "All symbols with saved daily bars", ...summarizeExitSamples(all, true) },
      quality: { label: "Today's large profitable companies, with hindsight in the selection", ...summarizeExitSamples(quality, true) } };
  });
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await runExitRuleStudy(), null, 2)); }
  catch (error) {
    const message = error instanceof Error && [usage, "Saved benchmark daily history is required.", "Split-adjusted benchmark history is required.",
      "Broker trade history could not be merged.", "Owner results require a new JSON file within the private proof folder."].includes(error.message)
      ? error.message : "Exit-rule study failed while reading local evidence or writing proof.";
    console.error(message);
    process.exitCode = 1;
  }
}

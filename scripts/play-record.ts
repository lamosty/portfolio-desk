import { config } from "../src/config";
import { playInstrumentKey, playRecord, type OpeningValue } from "../src/calc/play-record";
import { withCachedData } from "../src/data/access";
import { historyBars } from "../src/data/bars";
import { flexWealth } from "../src/data/flex";
import { MARKET } from "../src/data/market-universe";
import { companyFor } from "../src/data/sec";
import { expectedHistorySessions } from "../src/data/volume";
import { brokerStockInputs } from "./exit-rule-study";
import { privateStudyOutput } from "./time-flag-study";

const pooledProduct = /\b(?:ETF|ETN|ETP|UCITS|FUND|INDEX|TRUST|EXCHANGE[ -]TRADED)\b/i;

async function savedPlayRecord(since: string, dealDay: string) {
  const history = historyBars("SPY").map(bar => bar.date);
  const { stockTrades, record } = brokerStockInputs(expectedHistorySessions(history));
  const settings = config();
  const display = settings.dailyPage?.instruments ?? {};
  const publicFunds = new Set<string>(MARKET.map(([symbol]) => symbol));
  const cryptoProducts = new Set((settings.tradesVsNothing?.proxies ?? []).filter(p => p.kind === "bitcoin").map(p => p.symbol));
  const excludedProduct = (symbol: string) => publicFunds.has(symbol) || cryptoProducts.has(symbol)
    || display[symbol]?.kind === "crypto" || display[symbol]?.kind === "fund";
  const stocks = stockTrades.filter(t => !excludedProduct(t.symbol));
  const stockKeys = new Set(stocks.map(playInstrumentKey));
  const knownStocks = new Set(stocks.map(t => t.symbol));
  const knownProducts = new Set(record.trades.filter(t => t.assetClass === "CRYPTO" || t.assetClass === "IND"
    || t.assetClass === "STK" && pooledProduct.test(t.description) && !knownStocks.has(t.symbol)).map(t => t.symbol));
  const optionUnderliers = [...new Set(record.trades.filter(t => t.assetClass === "OPT" && !t.modelScoped).map(t => t.underlying))];
  const equityOptions = new Set<string>();
  let excludedOptionUnderliers = 0, unresolvedOptionUnderliers = 0;
  for (const symbol of optionUnderliers) {
    if (excludedProduct(symbol) || knownProducts.has(symbol)) { excludedOptionUnderliers++; continue; }
    if (knownStocks.has(symbol) || display[symbol]?.kind === "company") { equityOptions.add(symbol); continue; }
    const issuer = await companyFor(symbol).catch(() => undefined);
    if (!issuer) unresolvedOptionUnderliers++;
    else if (pooledProduct.test(issuer.name)) excludedOptionUnderliers++;
    else equityOptions.add(symbol);
  }
  const trades = record.trades.filter(t => t.assetClass === "STK" && stockKeys.has(playInstrumentKey(t))
    || t.assetClass === "OPT" && equityOptions.has(t.underlying));
  const coverage = record.accountCoverage ?? [{ account: record.account!, from: record.coveredFrom, to: record.coveredUntil, gaps: record.coverageGaps ?? [], currency: undefined }];
  const nav: OpeningValue[] = [];
  const baseByAccount = new Map<string, string>();
  for (const row of coverage) {
    const statements = flexWealth(row.account);
    const currencies = new Set([row.currency, ...statements.map(w => w.currency)].filter((currency): currency is string => !!currency && /^[A-Z]{3}$/.test(currency)));
    if (currencies.size === 1) baseByAccount.set(row.account, [...currencies][0]!);
    const reportedDates = new Set<string>();
    for (const statement of statements) {
      const values = statement.dailyNav?.length ? statement.dailyNav : statement.nav === undefined ? [] : [{ date: statement.date, nav: statement.nav }];
      for (const value of values) {
        if (!Number.isFinite(value.nav) || value.nav <= 0) continue;
        reportedDates.add(JSON.stringify([value.date, statement.currency]));
        nav.push({ account: row.account, date: value.date, currency: statement.currency, value: value.nav });
      }
    }
    for (const { dailyReturn, currency } of statements) {
      if (!dailyReturn) continue;
      // As in the Flex NAV parser, the report's opening balance is the prior day's endpoint.
      const date = new Date(Date.parse(dailyReturn.from) - 864e5).toISOString().slice(0, 10);
      if (!reportedDates.has(JSON.stringify([date, currency]))) nav.push({ account: row.account, date, currency, value: dailyReturn.startingNav });
    }
  }
  const gapsByAccount = new Map(coverage.map(row => [row.account, row.gaps]));
  const results = playRecord(trades, nav, { since, dealDay, transfers: record.transfers, splits: record.corporateActions, gapsByAccount, baseByAccount });
  return { history: { accounts: coverage.length, coveredFrom: record.firstCoveredDate ?? coverage.map(row => row.from).sort()[0],
    coveredThrough: record.coveredUntil, accountGaps: coverage.reduce((count, row) => count + row.gaps.length, 0),
    accountsWithDatedValues: new Set(nav.map(row => row.account)).size, portfolioValuesFrom: nav.map(row => row.date).sort()[0] ?? null,
    excludedOptionUnderliers, unresolvedOptionUnderliers }, ...results };
}

if (import.meta.main) {
  try {
    const [proofFlag, path, sinceFlag, since, dealFlag, dealDay, ...extra] = process.argv.slice(2);
    const isDay = (day: string | undefined): day is string => !!day && /^\d{4}-\d{2}-\d{2}$/.test(day)
      && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
    if (!proofFlag || !path || sinceFlag !== "--since" || dealFlag !== "--deal-day" || !isDay(since) || !isDay(dealDay) || dealDay < since || extra.length) {
      throw new Error("Missing record dates or proof path.");
    }
    const write = privateStudyOutput([proofFlag, path]);
    write(await withCachedData(() => savedPlayRecord(since, dealDay)));
  } catch {
    console.error("Play record failed. It requires saved broker history and arguments --proof <new private JSON path> --since <YYYY-MM-DD> --deal-day <YYYY-MM-DD>.");
    process.exitCode = 1;
  }
}

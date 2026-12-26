import { lastAccountReading, readingNewerThanStatement, statementDate } from "./account-readings";
import type { LiveSnapshot } from "./ibkr";
import { flexPositions, type FlexPositions } from "./flex";

// A data module, so jobs such as the weekly bitcoin band rule can read the statement in the
// reading's shape without importing a page module.

/** The end-of-day statement in the reading's shape. Each position's value is divided by the
 * rate the page multiplies it by again, so weights equal the statement's own base values.
 * A missing value or rate stays NaN, which the page shows as unavailable. Statement asset
 * classes use the broker's own STK/OPT/FOP codes, as readings do. fetchedAt is the statement
 * date, not an instant. */
export function statementSnapshot(f: FlexPositions, warnings?: string[]): LiveSnapshot {
  const baseCurrency = f.baseCurrency ?? "unknown", fx: Record<string, number> = {};
  const asOf = statementDate(f.asOf);
  for (const p of f.positions) {
    if (p.pricingDate && p.pricingDate < asOf)
      warnings?.push(`${p.symbol}: holding price is from ${p.pricingDate}, older than the statement end of ${asOf}. Account value is unavailable.`);
    else if (!p.pricingDate)
      warnings?.push(`${p.symbol}: holding price date is missing, invalid or after the statement end. Its price and value are unavailable.`);
  }
  for (const p of f.positions) if (p.currency !== baseCurrency && p.fxRateToBase !== undefined
    && Number.isFinite(p.fxRateToBase) && p.fxRateToBase > 0) fx[p.currency] ??= p.fxRateToBase;
  return { account: f.account, fetchedAt: statementDate(f.asOf) || "undated", accounts: 1, baseCurrency,
    // A statement without a cash figure leaves cash not known (NaN), never zero; readers test finite().
    netLiquidation: f.navBase ?? 0, netLiquidationAvailable: f.navBase !== undefined, totalCash: f.cashBase ?? NaN, fx, fills: [],
    positions: f.positions.map(p => {
      const rate = p.currency === baseCurrency ? 1 : fx[p.currency];
      return { symbol: p.symbol, ...(p.conId !== undefined ? { conId: p.conId } : {}), secType: p.assetClass, currency: p.currency,
        quantity: p.quantity, marketPrice: p.markPrice ?? NaN, ...(p.pricingDate ? { pricingDate: p.pricingDate } : {}), marketValue: p.valueBase !== undefined && rate ? p.valueBase / rate : NaN,
        avgCost: p.avgCost ?? NaN, unrealizedPnl: NaN, ...(p.option ? { option: p.option } : {}) };
    }) };
}

export type SavedAccountBook = { kind: "reading" | "statement"; stamp: string; account: LiveSnapshot; statementGeneratedAt?: string };
/** The saved book the page projects, chosen as the account tools choose when the broker is away:
 * the newest reading, unless the end-of-day statement already covers that reading's session.
 * An unreadable statement leaves the reading alone, as each reader did before it used this chooser.
 * No age limit here: a reader that has one keeps its own. */
export function savedAccountBook(warnings?: string[]): SavedAccountBook | undefined {
  let statement: FlexPositions | undefined;
  try { statement = flexPositions(); } catch { warnings?.push("Statement account scope unavailable."); }
  const reading = lastAccountReading(statement?.account, warnings);
  if (reading && readingNewerThanStatement(reading, statement?.asOf)) return { kind: "reading", stamp: reading.fetchedAt, account: reading };
  if (!statement) return undefined;
  const account = statementSnapshot(statement, warnings);
  return { kind: "statement", stamp: account.fetchedAt, account, statementGeneratedAt: statement.generatedAt };
}

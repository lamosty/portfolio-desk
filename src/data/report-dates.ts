import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { loadThemes } from "../calc/themes";
import { readWatchlist, watchlistSymbols } from "./watchlist";
import { flexPositions } from "./flex";
import { lastAccountReading, readingNewerThanStatement } from "./account-readings";
import type { ReportStore } from "../calc/report-moves";

function savedPositions() {
  const statement = flexPositions(), saved = lastAccountReading(statement?.account);
  const positions = saved && (!statement || readingNewerThanStatement(saved, statement.asOf)) ? saved.positions : statement?.positions ?? [];
  return positions.filter(p => p.quantity !== 0);
}
export function savedHoldingSymbols() {
  return savedPositions().map(p => p.option?.underlying ?? p.symbol);
}
/** Held symbols whose position is worth something: a known market value of zero (a worthless right, a delisted line) drops out. */
export function savedValuedHoldingSymbols() {
  return savedPositions().filter(p => ("marketValue" in p ? p.marketValue : p.valueBase) !== 0).map(p => p.option?.underlying ?? p.symbol);
}
/** Held shares priced in US dollars, the filter of the whats_new results loop: no options, funds in other currencies or non-US listings. */
export function savedUsShareSymbols() {
  return savedPositions().filter(p => p.currency === "USD" && ("assetClass" in p ? p.assetClass : p.secType) === "STK").map(p => p.symbol);
}
/** Holdings whose company files with the SEC: shares priced in US dollars and the underlyings of dollar options.
 * A line listed in another currency (a European fund, say) can share its ticker with an unrelated US filer, whose
 * filings would then be read as the holding's. */
export function savedSecFilerSymbols() {
  return [...new Set(savedPositions().filter(p => p.currency === "USD" && (p.option || ("assetClass" in p ? p.assetClass : p.secType) === "STK"))
    .map(p => p.option?.underlying ?? p.symbol))];
}
export function reportSymbols() {
  const themes = Object.entries(loadThemes().universes).filter(([key]) => !key.startsWith("_") && key !== "inverse").flatMap(([, xs]) => xs);
  return [...new Set([...themes, ...watchlistSymbols(readWatchlist()), ...savedHoldingSymbols()].map(x => x.toUpperCase()).filter(x => /^[A-Z][A-Z0-9.-]{0,14}$/.test(x)))].sort();
}
export function reportFile(symbol: string) {
  if (!/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol)) throw new Error("Invalid report-date symbol.");
  return join(config().dataDir, "report-dates", `${symbol}.json`);
}
export function readReportDates(symbol: string): ReportStore | undefined {
  const file = reportFile(symbol);
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, "utf8")) as ReportStore;
  if (value.symbol !== symbol || !Array.isArray(value.reports) || !Array.isArray(value.sources)) throw new Error("Invalid stored report dates.");
  return value;
}
export function saveReportDates(value: ReportStore) {
  const file = reportFile(value.symbol);
  mkdirSync(join(config().dataDir, "report-dates"), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value)); renameSync(temp, file);
}

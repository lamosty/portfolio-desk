import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { historyBars, type Bar } from "../src/data/bars";

type PriceRow = Pick<Bar, "date" | "close" | "complete" | "provenance">;
type Call = { date: string; asset: string; [key: string]: unknown };
const validDate = (date: unknown): date is string => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
  && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

export function callAsset(asset: string) {
  const key = asset.trim().toUpperCase();
  if (["BTC", "BITCOIN", "BTC-USD", "BTCUSD"].includes(key)) return { symbol: "BTC", proxy: null };
  if (["S&P 500", "S&P500", "SP500", "SPX", "^GSPC"].includes(key)) return { symbol: "SPY", proxy: "SPY ETF close, a proxy for the S&P 500 index" };
  if (["NASDAQ 100", "NASDAQ100", "NDX", "^NDX"].includes(key)) return { symbol: "QQQ", proxy: "QQQ ETF close, a proxy for the Nasdaq 100 index" };
  // 'Nasdaq' alone could mean Composite or 100. Require an explicit asset;
  // silently substituting QQQ would grade a different call.
  if (key === "NASDAQ") return { symbol: null, proxy: "Ambiguous index: specify Nasdaq 100, a saved Composite symbol, or an ETF" };
  if (!/^[A-Z0-9][A-Z0-9 .^/\-]{0,31}$/.test(key)) throw Error("Invalid call asset.");
  return { symbol: key, proxy: null };
}

export function priceCalls(calls: Call[], readHistory: (symbol: string) => PriceRow[]) {
  const histories = new Map<string, Map<string, PriceRow>>();
  return calls.map(call => {
    const postId = call.postId ?? call.post_id ?? call.id, callType = call.callType ?? call.call_type ?? call.type ?? call.call;
    if (typeof postId !== "string" || !/^[1-9][0-9]{0,18}$/.test(postId) || !validDate(call.date) || typeof call.asset !== "string"
      || typeof callType !== "string" || !callType.trim() || call.level != null && (typeof call.level !== "number" || !Number.isFinite(call.level))) throw Error("Invalid call row.");
    const asset = callAsset(call.asset);
    if (asset.symbol && !histories.has(asset.symbol)) histories.set(asset.symbol, new Map(readHistory(asset.symbol)
      .filter(b => validDate(b.date) && b.complete !== false && Number.isFinite(b.close) && b.close > 0).map(b => [b.date, b])));
    const price = (days: number) => {
      const date = plusDays(call.date, days), row = asset.symbol ? histories.get(asset.symbol)?.get(date) : undefined;
      return { date, status: row ? "available" : "missing", close: row?.close ?? null, source: row?.provenance?.source ?? null };
    };
    // Enrichment never deletes a miss or supplies a subjective verdict. Exact
    // calendar-day prices only: weekends, absent history and future dates stay missing.
    return { ...call, postId, callType, priceSymbol: asset.symbol, proxy: asset.proxy, levelComparable: !!asset.symbol && !asset.proxy,
      priceThen: price(0), price30: price(30), price90: price(90), decided: call.decided ?? null };
  });
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), flags = new Map<string, string>();
    for (let i = 0; i < args.length; i += 2) {
      if (!["--input", "--output", "--btc-history"].includes(args[i]!) || !args[i + 1] || flags.has(args[i]!)) throw Error("Invalid price arguments.");
      flags.set(args[i]!, args[i + 1]!);
    }
    const input = flags.get("--input"), output = flags.get("--output");
    if (!input || !output || !flags.get("--btc-history") || resolve(input) === resolve(output)) throw Error("Separate input and output paths required.");
    const calls = readFileSync(input, "utf8").split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    const bitcoinFile = flags.get("--btc-history")!;
    const rows = priceCalls(calls, symbol => {
      if (symbol !== "BTC") return historyBars(symbol);
      // Missing local bitcoin data is evidence, never a reason to fetch it.
      try { const data = JSON.parse(readFileSync(bitcoinFile, "utf8")); if (!Array.isArray(data)) return []; return data.map(b => ({ ...b, provenance: { source: bitcoinFile } })); }
      catch { return []; }
    });
    writeFileSync(output, rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), { mode: 0o600, flag: "wx" });
    console.log(JSON.stringify({ rows: rows.length, missingCallDate: rows.filter(r => r.priceThen.status === "missing").length,
      missing30: rows.filter(r => r.price30.status === "missing").length, missing90: rows.filter(r => r.price90.status === "missing").length, paidRequestsMade: 0 }));
  } catch { console.error("Call input, local history or new output file unavailable."); process.exitCode = 1; }
}

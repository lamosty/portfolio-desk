/** Public proxies used by the market tool and prioritized by daily collection. */
export const MARKET = [
  ["SPY", "S&P 500"], ["QQQ", "Nasdaq 100"], ["IWM", "Russell 2000"], ["RSP", "S&P equal weight"], ["QQQE", "Nasdaq 100 equal weight"], ["DIA", "Dow"],
  ["SMH", "Semis"], ["XLK", "Tech"], ["XLF", "Financials"], ["XLE", "Energy"], ["XLY", "Discretionary"], ["XLP", "Staples"],
  ["TLT", "20y Treasuries"], ["HYG", "High yield"], ["GLD", "Gold"], ["SLV", "Silver"], ["USO", "Oil"], ["UNG", "Nat gas"],
  ["IBIT", "Bitcoin ETF"], ["VIXY", "VIX futures"], ["FXI", "China"], ["EWY", "Korea"],
] as const;

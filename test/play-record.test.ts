import { expect, test } from "bun:test";
import { playRecord, playRecordLine } from "../src/calc/play-record";
import { parseFlexTrades } from "../src/data/flex";

type Fill = [date: string, asset: "STK" | "OPT", side: "BUY" | "SELL", quantity: number, marker: string, pnl?: number, account?: string, time?: string];
const fills = (...rows: Fill[]) => parseFlexTrades(`<FlexStatement accountId="fictional" currency="EUR" fromDate="20320801" toDate="20321125">
  ${rows.map(([date, asset, side, quantity, marker, pnl, account, time]) => `<Trade levelOfDetail="EXECUTION" accountId="${account ?? "fictional"}"
  tradeDate="${date}" dateTime="${date};${time ?? "120000"}" assetCategory="${asset}" symbol="${asset === "STK" ? "FICX" : "FICY"}" conid="${asset === "STK" ? 1 : 2}"
  buySell="${side}" quantity="${quantity}" tradePrice="1" multiplier="${asset === "OPT" ? 100 : 1}" currency="USD" fxRateToBase="0.5" openCloseIndicator="${marker}"
  ${pnl === undefined ? "" : `fifoPnlRealized="${pnl}"`} />`).join("")}
  </FlexStatement>`).trades;
const value = (date: string, amount = 1_000) => ({ account: "fictional", currency: "EUR", date, value: amount });
const dates = { since: "2032-09-01", dealDay: "2032-10-15" };

test("aggregates partial exits and adds into one episode and splits by opening date", () => {
  const trades = fills(["20321001", "STK", "BUY", 2, "O"], ["20321014", "STK", "BUY", 1, "O"],
    ["20321021", "STK", "SELL", 1, "C", 40], ["20321102", "STK", "SELL", 2, "C", -20],
    ["20321015", "OPT", "SELL", 1, "O"], ["20321019", "OPT", "BUY", 1, "C", -10]);
  const record = playRecord(trades, [value("2032-10-01"), value("2032-10-15")], dates);
  expect(record.positions.map(p => [p.result, p.holdingDays, p.portfolioPoints])).toEqual([["loss", 4, -0.5], ["win", 32, 1]]);
  expect(record.byAsset.STK!.beforeDeal.wins).toBe(1);
  expect(record.byAsset.OPT!.sinceDeal.losses).toBe(1);
  expect(record.all.winLossRatio).toBe(2);
  expect(record.all.sumPoints).toBe(0.5);
  expect(record.positions.map(p => p.returnOnCostPct)).toEqual([-10, 1000 / 1.5]);
  expect(record.all.costWinLossRatio).toBeCloseTo(100 / 1.5);
  expect(playRecordLine(record.all)).toContain("1 of 2 won");
});

test("keeps missing exact-day value or reported profit separate from a flat result", () => {
  const trades = fills(["20320901", "STK", "BUY", 1, "O"], ["20320903", "STK", "SELL", 1, "C", 10],
    ["20320904", "STK", "BUY", 1, "O"], ["20320908", "STK", "SELL", 1, "C", 0],
    ["20320910", "STK", "BUY", 1, "O"], ["20320911", "STK", "SELL", 1, "C"]);
  const record = playRecord(trades, [value("2032-09-04"), value("2032-09-10"), value("2032-09-02")], dates);
  expect(record.positions.map(p => [p.result, p.portfolioPoints])).toEqual([["win", null], ["flat", 0], ["unavailable", null]]);
  expect(record.all).toMatchObject({ withPoints: 1, count: 3, wins: 1, flats: 1, hitRatePct: 50, sumPoints: 0 });
  expect(record.positions.map(p => p.returnOnCostPct)).toEqual([1000, 0, null]);
});

test("honors splits and reversals without joining accounts or crossing statement gaps", () => {
  const trades = fills(["20320820", "STK", "BUY", 2, "O"], ["20320909", "STK", "SELL", 5, "C;O", 20],
    ["20320914", "STK", "BUY", 1, "C", -8], ["20320912", "STK", "SELL", 1, "C", 99, "predecessor"],
    ["20320915", "STK", "BUY", 1, "O"], ["20320922", "STK", "SELL", 1, "C", 5]);
  const splits = [{ account: "fictional", assetClass: "STK", conId: 1, date: "2032-09-08", reportingDay: "2032-09-08",
    symbol: "FICX", currency: "USD", ratio: 2 }];
  const gapsByAccount = new Map([["fictional", [{ from: "2032-09-16", to: "2032-09-17" }]]]);
  const record = playRecord(trades, [value("2032-08-20"), value("2032-09-09")], { ...dates, splits, gapsByAccount });
  expect(record.positions.map(p => p.portfolioPoints)).toEqual([1, -0.4]);
  expect(record.positions.map(p => p.returnOnCostPct)).toEqual([1000, -800]);
  expect(record.unmatchedCloses).toBe(1);
  expect(record.excludedClosures).toBe(1);
});

test("uses the latest valid same-account and currency value within 31 days of the opening", () => {
  const trades = fills(["20320930", "STK", "BUY", 1, "O"], ["20321001", "STK", "SELL", 1, "C", 10],
    ["20321002", "STK", "BUY", 1, "O"], ["20321003", "STK", "SELL", 1, "C", -10]);
  const record = playRecord(trades, [value("2032-10-04"), value("2032-08-30", 500),
    value("2032-09-29", 600), value("2032-09-29", 700), { ...value("2032-09-30"), account: "other" },
    { ...value("2032-10-02"), currency: "USD" }], dates);
  expect(record.positions.map(p => [p.portfolioValueDate, p.portfolioPoints])).toEqual([["2032-08-30", 1], [null, null]]);
  expect(record.all).toMatchObject({ withPoints: 1, withExactPortfolioValue: 0, withCost: 2 });
});

test("allows simultaneous partial fills when the opposite side has a distinct timestamp", () => {
  const trades = fills(["20320901", "STK", "BUY", 1, "O"], ["20320901", "STK", "BUY", 1, "O"],
    ["20320901", "STK", "SELL", 2, "C", 10, undefined, "130000"],
    ["20320902", "STK", "BUY", 1, "O"], ["20320902", "STK", "SELL", 1, "C", 8]);
  const record = playRecord(trades, [value("2032-09-01")], dates);
  expect(record.positions.map(p => [p.holdingDays, p.portfolioPoints])).toEqual([[0, 0.5]]);
  expect(record.excludedClosures).toBe(1);
});

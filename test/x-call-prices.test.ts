import { expect, test } from "bun:test";
import { callAsset, priceCalls } from "../scripts/price-x-calls";

test("calendar-day enrichment retains misses, undecided calls and missing dates without network or shifting weekends", () => {
  const calls = [
    { id: "123", date: "2024-01-01", asset: "bitcoin", type: "top", level: null, decided: "miss" },
    { postId: "456", date: "2024-01-01", asset: "S&P 500", callType: "up", level: 5000 },
    { post_id: "789", date: "2024-01-01", asset: "Nasdaq", call: "down" },
  ];
  const rows = priceCalls(calls, symbol => symbol === "BTC" ? [{ date: "2024-01-01", close: 42000 }, { date: "2024-01-31", close: 43000 }, { date: "2024-03-31", close: 70000 }] : [{ date: "2024-01-01", close: 475 }, { date: "2024-03-28", close: 500 }]);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ decided: "miss", priceThen: { close: 42000 }, price30: { date: "2024-01-31", close: 43000 }, price90: { date: "2024-03-31", close: 70000 } });
  expect(rows[1]).toMatchObject({ decided: null, priceSymbol: "SPY", levelComparable: false, price90: { date: "2024-03-31", close: null, status: "missing" } });
  expect(rows[2]!.priceThen.status).toBe("missing");
  expect(callAsset("Nasdaq 100").symbol).toBe("QQQ");
  expect(() => priceCalls([{ id: "123", date: "2024-02-30", asset: "BTC", type: "up" }], () => [])).toThrow();
  expect(priceCalls([{ id: "123", date: "2024-01-01", asset: "BTC", type: "up" }], () => [{ date: "2024-01-01", close: 42, complete: false }])[0]!.priceThen.status).toBe("missing");
});

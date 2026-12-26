import { expect, test } from "bun:test";
import type { Bar } from "../src/data/bars";
import { okxFundingDays, parseOkxFunding } from "../src/data/btc-leverage";
import { HOUR, DAY } from "../src/data/btc-series";

test("OKX must not publish a full-day rate when an interior settlement is missing", () => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  const complete = [0, 8, 16, 24].map(h => ({ fundingTime: String(start + h * HOUR), fundingRate: "0.0001" }));
  expect(okxFundingDays(parseOkxFunding({ code: "0", data: complete }), start, start + DAY))
    .toEqual([{ date: "2026-12-01", fundingPct8h: 0.01, fundingEvents: 3 }]);
  const missing = complete.filter((_, i) => i !== 2);
  expect(okxFundingDays(parseOkxFunding({ code: "0", data: missing }), start, start + DAY)).toEqual([]);
});

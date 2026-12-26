import { expect, test } from "bun:test";
import type { Bar } from "../src/data/bars";
import { refreshRealLevels } from "../src/data/real-levels";

test("the next morning must replace a currency close first captured before the venue finished", async () => {
  type Saved = { symbol: string; currency: string; fetchedDay: string; bars: Bar[] };
  let saved: Saved | undefined, at = "2026-12-09T22:10:00Z", price = 1.10, opens: [string, number][] = [["2026-12-09", 1.09]];
  const deps = {
    now: () => at, targets: [{ symbol: "EURUSD=X", currency: "USD" }],
    read: () => saved,
    save: (symbol: string, currency: string, bars: Bar[], fetchedDay: string) => { saved = { symbol, currency, bars, fetchedDay }; },
    fetchJson: async () => ({ chart: { result: [{
      meta: { symbol: "EURUSD=X", currency: "USD", exchangeTimezoneName: "Europe/London", regularMarketPrice: price, regularMarketTime: Date.parse(at) / 1000 },
      timestamp: opens.map(([date]) => Date.parse(`${date}T00:00:00Z`) / 1000),
      indicators: { quote: [{ open: opens.map(([, open]) => open), close: opens.map(([, open]) => open) }] },
    }] } }),
  };
  await refreshRealLevels(deps);
  expect(saved?.bars.at(-1)).toMatchObject({ date: "2026-12-09", close: 1.10, complete: false });
  at = "2026-12-10T08:00:00Z"; price = 1.13; opens = [["2026-12-09", 1.09], ["2026-12-10", 1.11]];
  await refreshRealLevels(deps);
  expect(saved?.bars.at(-1)).toMatchObject({ date: "2026-12-09", close: 1.11, complete: true });
  opens = [["2026-12-09", 1.09], ["2026-12-10", 1.12]];
  expect((await refreshRealLevels(deps)).results[0]?.state).toBe("current");
  expect(saved?.bars.at(-1)?.close).toBe(1.11);
});

import { expect, test } from "bun:test";
import type { Bar } from "../src/data/bars";
import { DAY } from "../src/data/btc-series";
import { recordBlock } from "../src/calc/positioning-read";

test("peer volume from last month must not be presented as this session's peer activity", () => {
  const series = (last: string): Bar[] => {
    const dates: string[] = [];
    for (let at = Date.parse(`${last}T12:00:00Z`); dates.length < 21; at -= DAY) {
      const d = new Date(at);
      if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.unshift(d.toISOString().slice(0, 10));
    }
    return dates.map((date, i) => ({ date, close: 100, volume: i === 20 ? 2_000 : 1_000 }));
  };
  const result = recordBlock({ bars: series("2026-12-09"), options: [], extended: [], short: [],
    peers: [{ symbol: "FICY", bars: series("2026-11-02"), options: [], short: [] }],
  });
  const line = result.lines.find(l => l.includes("of 1 peers")) ?? "";
  expect(line).not.toContain("Dec 9: of 1 peers (FICY), 1 of 1 traded more than their 20-session average");
  expect(line).toContain("1 peers not current for volume on Dec 9");
});

test("peers use the holding's option session and short settlement date", () => {
  const options = (end: string) => Array.from({ length: 21 }, (_, i) => {
    const session = new Date(Date.parse(`${end}T12:00:00Z`) - (20 - i) * DAY).toISOString().slice(0, 10);
    const expiry = new Date(Date.parse(`${session}T12:00:00Z`) + 30 * DAY).toISOString().slice(0, 10);
    return { session, pass: "close" as const, fetchedAt: `${session}T22:00:00Z`, source: "live" as const,
      price: 100, callVolume: 100, putVolume: 100, callOpenInterest: 100, putOpenInterest: 100,
      expiries: [], pricedMoves: [], busiest: [], putCall: { expiry,
        put: { strike: 90, delta: -0.25, iv: 0.4, mid: i === 20 ? 2 : 1 },
        call: { strike: 110, delta: 0.25, iv: 0.3, mid: 1 }, ivDifference: 0.1, midRatio: i === 20 ? 2 : 1 } };
  });
  const short = (end: string) => ["2026-10-15", end].map((settlementDate, i) => ({
    settlementDate, fetchedAt: "2026-12-10T12:00:00Z", shortShares: 100 + 100 * i, priorCycleRevised: false,
  }));
  const holding = { bars: [{ date: "2026-12-09", close: 100, volume: 100 }], options: options("2026-12-08"), short: short("2026-11-30"), extended: [] };
  const peers = [
    { symbol: "OLD", bars: [], options: options("2026-11-02"), short: short("2026-11-13") },
    { symbol: "CURRENT", bars: [], options: options("2026-12-08"), short: short("2026-11-30") },
  ];
  const line = recordBlock({ ...holding, peers }).lines.at(-1)!;
  expect(line).toContain("1 of 1 with enough option history have dearer puts");
  expect(line).toContain("1 peers not current for options on Dec 8");
  expect(line).toContain("1 of 1 with two settlement dates show short interest rising as of Nov 30");
  expect(line).toContain("1 peers not current for short interest on Nov 30");
  // Later observations must not change an earlier reference session's comparison.
  peers[1]!.options.push(...options("2026-12-10").slice(-1));
  expect(recordBlock({ ...holding, peers }).lines.at(-1)).toBe(line);
});

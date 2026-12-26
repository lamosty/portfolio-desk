import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
let proof: any;
beforeAll(async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/daily-price-evidence-probe.ts")], { stdout: "pipe", stderr: "pipe", env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(err); proof = JSON.parse(out);
});
test("the daily OHLCV interface labels partial price/volume with original source and adjustment evidence", () => {
  expect(proof.raw.bars.map((b: any) => [b.date, b.close, b.complete, b.volumeComplete])).toEqual([["2026-10-01", 10, true, true], ["2026-10-02", 99, false, false]]);
  expect(proof.raw.bars[1].provenance).toEqual({ source: "marketdata-app", fetchedAt: "2026-10-02T16:45:00.000Z", adjustment: "split-adjusted price; dividends unadjusted", session: "regular", currency: "USD", volumeBasis: "provider reported trades" });
});
test("direct broker daily closes omit the unfinished day and keep unknown volume unavailable", () => {
  expect(proof.broker.map((b: any) => [b.date, b.close, b.complete, b.volumeComplete])).toEqual([["2026-10-01", 10, true, false]]);
  expect(proof.broker[0].provenance).toEqual({ source: "ibkr-tws-historical-bars", fetchedAt: "2026-10-02T16:45:00.000Z", adjustment: "split-adjusted price; dividends unadjusted", session: "regular", currency: "USD", volumeBasis: "IBKR filtered trades" });
});
test("reading an early cached candle after the close cannot certify it as a complete close", () => {
  expect(proof.cached.map((b: any) => [b.date, b.close, b.complete, b.source])).toEqual([["2026-10-01", 10, true, "marketdata"]]);
  expect(proof.cached[0].provenance.fetchedAt).toBe("2026-10-02T16:45:00.000Z");
  expect(proof.requests).toBe(1);
});

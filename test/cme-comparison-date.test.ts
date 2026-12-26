import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmeLine, CME_SPEC } from "../src/data/btc-leverage";
import { mergeSeries } from "../src/data/btc-series";

const root = mkdtempSync(join(tmpdir(), "cme-interval-"));

test("missing CME weeks must not turn a fortnight's change into a weekly change", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  mergeSeries(root, CME_SPEC, [{ date: "2026-11-17", oiBtc: 80_000 }, { date: "2026-12-01", oiBtc: 88_000 }], now);
  const line = cmeLine(root, now, () => 100_000);
  expect(line).toContain("88,000 BTC");
  expect(line).not.toContain("10.0% on the week");
  expect(line).toContain("10.0% since 2026-11-17");
});

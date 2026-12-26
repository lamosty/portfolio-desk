import { expect, test } from "bun:test";
import { freshnessProbe } from "./fixtures/freshness-runner";

test("the next earnings event excludes a completed issuer-confirmed result", async () => {
  const r = await freshnessProbe("symbol-pending-earnings-probe", "next");
  expect(r.pending).toEqual([["2026Q3", false], ["2026Q4", true]]);
  expect(r.result.earnings.next?.fiscal).toBe("2026Q4");
});

test("the symbol option window reaches the next pending earnings event", async () => {
  const r = await freshnessProbe("symbol-pending-earnings-probe", "options");
  expect(r.optionRequests).toHaveLength(1);
  expect(r.optionRequests[0].dte).toBe(65);
});

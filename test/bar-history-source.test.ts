import { expect, test } from "bun:test";
import { freshnessProbe } from "./fixtures/freshness-runner";
const probe = (mode: string) => freshnessProbe("bar-history-source-probe", mode);

test("daily history metadata uses the selected whole-source fallback", async () => {
  const r = await probe("fallback");
  expect(r.selected).toHaveLength(1);
  expect(r.status).toMatchObject({ asOf: "2026-12-09", firstDate: "2026-12-09", completeBars: 1, sources: ["legacy-provider"], adjustmentBases: ["legacy-basis"] });
  expect(r.status.latest).toEqual(r.selected[0]);
});

test("skipped owned observations remain separately labelled as incomplete coverage", async () => {
  const r = await probe("fallback");
  expect(r.status.incompleteCoverage).toEqual([{ status: "incomplete", dates: ["2026-12-10"], sources: ["ibkr-tws-historical-bars"], adjustmentBases: ["split-adjusted price; dividends unadjusted"] }]);
  expect(r.status.incompleteDates).toEqual([]);
});

test("an incomplete-only source has no closing-price provenance", async () => {
  const r = await probe("incomplete-only");
  expect(r.selected).toEqual([]);
  expect(r.status).toMatchObject({ asOf: null, completeBars: 0, sources: [], adjustmentBases: [], latest: null });
  expect(r.status.incompleteCoverage[0]).toMatchObject({ status: "incomplete", dates: ["2026-12-10"] });
});

test("a complete owned series keeps its own closing-price basis and partial coverage", async () => {
  const r = await probe("complete-owned");
  expect(r.status).toMatchObject({ asOf: "2026-12-08", sources: ["owned-provider"], adjustmentBases: ["owned-basis"], incompleteDates: ["2026-12-10"] });
  expect(r.status.latest).toEqual(r.selected[0]);
});

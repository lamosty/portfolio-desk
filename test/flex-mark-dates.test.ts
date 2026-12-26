import { expect, test } from "bun:test";
import { freshnessProbe } from "./fixtures/freshness-runner";
const probe = (mode: string) => freshnessProbe("flex-mark-dates-probe", mode);

test("an older open-position mark retains its row date and cannot certify statement-end account value", async () => {
  const r = await probe("older");
  expect(r.parsed.account).toBe("SYNTHETIC");
  expect(r.parsed.positions[0]).toMatchObject({ markPrice: 100, pricingDate: "2026-12-08" });
  expect(r.snapshot.positions[0]).toMatchObject({ marketPrice: 100, pricingDate: "2026-12-08" });
  expect(r.snapshot.netLiquidationAvailable).toBe(false);
  expect(r.parsed.navBase).toBeUndefined();
  expect(r.warnings.join(" ")).toContain("FICT");
  expect(r.warnings.join(" ")).toContain("2026-12-08");
  expect(r.warnings.join(" ")).toContain("2026-12-09");
});

for (const mode of ["future", "invalid", "malformed"]) test(`${mode} row dates do not supply a holding mark or value`, async () => {
  const r = await probe(mode);
  expect(r.parsed.positions[0].markPrice).toBeUndefined();
  expect(r.parsed.positions[0].valueBase).toBeUndefined();
  expect(r.snapshot.positions[0].marketPrice).toBeNull();
  expect(r.snapshot.netLiquidationAvailable).toBe(false);
  expect(r.warnings.join(" ")).toContain("FICT");
});

for (const mode of ["current", "absent"]) test(`${mode} row dates use the statement date consistently`, async () => {
  const r = await probe(mode);
  expect(r.snapshot.positions[0]).toMatchObject({ marketPrice: 100, pricingDate: "2026-12-09" });
  expect(r.snapshot.netLiquidationAvailable).toBe(true);
  expect(r.snapshot.netLiquidation).toBe(1100);
  expect(r.warnings).toEqual([]);
});

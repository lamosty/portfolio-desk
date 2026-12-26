import { describe, expect, test } from "bun:test";
import { parseFlexPositions } from "../src/data/flex";

describe("flex positions", () => {
  test("weights come from values, not IBKR's percentOfNAV (100 for options)", () => {
    const xml = `<FlexStatement toDate="20260925" whenGenerated="20260926;080000">
      <OpenPosition symbol="AAA" assetCategory="STK" currency="USD" fxRateToBase="0.9" position="10" markPrice="100" positionValue="1000" percentOfNAV="45.00" costBasisMoney="800" fifoPnlUnrealized="200" levelOfDetail="SUMMARY" />
      <OpenPosition symbol="AAA  270115C00130000" assetCategory="OPT" currency="USD" fxRateToBase="0.9" position="1" markPrice="0.5" positionValue="50" percentOfNAV="100.00" costBasisMoney="500" fifoPnlUnrealized="-450" underlyingSymbol="AAA" putCall="C" strike="130" expiry="20270115" multiplier="100" levelOfDetail="SUMMARY" />
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="955" />
    </FlexStatement>`;
    const f = parseFlexPositions(xml);
    expect(f.navBase).toBeCloseTo(900 + 45 + 955, 6);
    expect(f.positions.find((p) => p.assetClass === "OPT")!.weightPct).toBeCloseTo(2.37, 2);
    expect(f.positions.find((p) => p.assetClass === "STK")!.weightPct).toBeCloseTo(47.37, 2);
  });
});

test("missing Flex FX does not manufacture parity or a partial NAV", () => {
  const f = parseFlexPositions(`<FlexStatement toDate="20260925"><OpenPosition symbol="AAA" currency="USD" position="10" positionValue="1000" /><CashReportCurrency currency="BASE_SUMMARY" endingCash="1000" /></FlexStatement>`);
  expect(f.positions[0]!.valueBase).toBeUndefined();
  expect(f.positions[0]!.weightPct).toBeUndefined();
  expect(f.navBase).toBeUndefined();
});

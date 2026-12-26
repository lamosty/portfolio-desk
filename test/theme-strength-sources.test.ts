import { resetHttpFixture } from "./fixtures/http-state";
import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInvescoHoldings, parseRexHoldings, parseRoundhillHoldings, refreshThemes, rexHoldingsDate, type ThemeETFConfig } from "../src/data/etf-holdings";

beforeEach(resetHttpFixture);

const roundhill = `Date,Account,StockTicker,CUSIP,SecurityName,MoneyMarketFlag
10/16/2026,OZEM,AAA,12345A109,Synthetic stock,
10/16/2026,OTHER,BBB,12345A117,Other fund,
10/16/2026,OZEM,AM,F24539102,Foreign plain ticker,
10/16/2026,OZEM,123 HK,1234567,Foreign venue,
10/16/2026,OZEM,AAA TRS,12345A109 TRS,Synthetic stock SWAP,
10/16/2026,OZEM,FGXXX,31846V336,Money market fund,Y
`;
const rex = `Symbol,Name,Security Identifier,Weighting,Net Value,Shares Held
AAA,Synthetic stock,12345A109,50%,$100,1
AM,Foreign collision,F24539102,20%,$40,1
NXSN,Ambiguous foreign,BN6JDH901,10%,$20,1
123 HK,Foreign venue,,10%,$20,1
FGXXX,FIRST AMERICAN GOVERNMENT OBLI,31846V336,10%,$20,1
`;
const rexPage = (date = "10/15/2026") => `<div id="performance"><div class="as_of_date">As of 06/30/2026</div></div><div id="top-ten-holdings" class="d-100"><div class="as_of_date">As of ${date}</div><div class="t-row">Holdings</div></div>`;
const invesco = () => ({ cusip: "46138G706", effectiveDate: "2026-10-15", effectiveBusinessDate: "2026-10-15", totalNumberOfHoldings: 4, holdings: [
  { ticker: "AAA", issuerName: "Synthetic stock", cusip: "12345A109", securityTypeName: "Common Stock", securityTypeCode: "COM", currency: "USD", localCurrencyName: "US Dollar" },
  { ticker: "AM", issuerName: "Foreign collision", cusip: "F24539102", securityTypeName: "Common Stock", securityTypeCode: "COM", currency: "USD", localCurrencyName: "US Dollar" },
  { ticker: "BBB", issuerName: "Foreign currency despite USD fund valuation", cusip: "12345A117", securityTypeName: "Common Stock", securityTypeCode: "COM", currency: "USD", localCurrencyName: "Euro" },
  { ticker: null, issuerName: "Currency", cusip: null, securityTypeName: "Currency", securityTypeCode: "CURR", currency: "USD", localCurrencyName: null },
] });
const tan: ThemeETFConfig = { funds: { TAN: { issuer: "invesco", name: "Solar", url: "https://dng-api.invesco.com/cache/v1/accounts/en_US/shareclasses/46138G706/holdings/fund?idType=cusip&productType=ETF", optional: true } }, themes: { solar: { label: "Solar", funds: ["TAN"] } }, unsupportedThemes: {} };

test("Roundhill filters the exact fund, binds its published date and counts overseas, ambiguous and non-equity exclusions", () => {
  const p = parseRoundhillHoldings(roundhill, "OZEM", "2026-10-15");
  expect(p.symbols).toEqual(["AAA"]); expect(p.asOf).toBe("2026-10-15"); expect(p.rawAsOf).toBe("2026-10-16"); expect(p.sourceRows).toBe(5);
  expect(Object.values(p.excluded).reduce((a, n) => a + n, 0)).toBe(4);
  expect(() => parseRoundhillHoldings(roundhill, "OZEM", "2026-10-16")).toThrow("disagree");
  expect(() => parseRoundhillHoldings(roundhill.replace("10/16/2026,OZEM,AM", "10/17/2026,OZEM,AM"))).toThrow("mixed");
  expect(() => parseRoundhillHoldings("<html>Page Not Found</html>")).toThrow("HTML");
  expect(() => parseRoundhillHoldings(roundhill.replaceAll("10/16/2026", "02/30/2026"))).toThrow("Invalid holdings date");
  expect(() => parseRoundhillHoldings(roundhill + "10/16/2026,OZEM,AAA\n")).toThrow("malformed");
});
test("Invesco requires complete source counts and actual local currency, rejects malformed rows and keeps cash explicit", () => {
  const p = parseInvescoHoldings(JSON.stringify(invesco()));
  expect(p.symbols).toEqual(["AAA"]); expect(p.sourceRows).toBe(4); expect(p.asOf).toBe("2026-10-15");
  expect(p.excluded).toEqual({ "ambiguous listing identity": 1, "overseas or unsupported listing": 1, "cash, derivative or non-equity row": 1 });
  expect(() => parseInvescoHoldings(JSON.stringify({ ...invesco(), totalNumberOfHoldings: 5 }))).toThrow("full holdings count");
  expect(() => parseInvescoHoldings(JSON.stringify({ ...invesco(), effectiveDate: "2026-10-16" }))).toThrow();
  expect(() => parseInvescoHoldings(JSON.stringify({ ...invesco(), cusip: "wrong" }))).toThrow();
  expect(() => parseInvescoHoldings(JSON.stringify({ ...invesco(), holdings: [...invesco().holdings.slice(0, 3), { ticker: "BROKEN" }] }))).toThrow("malformed");
});
test("REX uses only the adjacent holdings date, never performance/NAV dates or ambiguous foreign tickers", () => {
  expect(rexHoldingsDate(rexPage())).toBe("2026-10-15");
  expect(() => rexHoldingsDate('<div id="performance">As of 10/15/2026</div>')).toThrow("date unavailable");
  expect(() => rexHoldingsDate(rexPage() + rexPage("10/16/2026"))).toThrow("ambiguous");
  const p = parseRexHoldings(rex, "2026-10-15");
  expect(p.symbols).toEqual(["AAA"]); expect(p.sourceRows).toBe(5);
  expect(p.excluded).toEqual({ "ambiguous listing identity": 2, "overseas or unsupported listing": 1, "cash, derivative or non-equity row": 1 });
  expect(() => parseRexHoldings("<html>Denied</html>", "2026-10-15")).toThrow("header");
});
test("excluded issuers make no request, report unavailable and cannot reuse cached sources", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-theme-terms-"));
  const m: ThemeETFConfig = {
    funds: {
      TAN: { ...tan.funds.TAN!, optional: false },
      OZEM: { issuer: "roundhill", name: "Synthetic category", url: "https://www.roundhillinvestments.com/etf/ozem/", optional: true },
      DRNZ: { issuer: "rex", name: "Synthetic category", url: "https://www.rexshares.com/drnz/", optional: true },
    },
    themes: { solar: { label: "Solar", funds: ["TAN"] }, combined: { label: "Combined", funds: ["OZEM", "DRNZ"] } },
    unsupportedThemes: {},
  };
  let requests = 0;
  const download = async () => { requests++; throw new Error("Excluded source was contacted"); };
  for (const allowUnavailable of [false, true]) {
    mkdirSync(join(dir, "sources"), { recursive: true });
    writeFileSync(join(dir, "sources", "issuer-universes.json"), JSON.stringify({ sources: [
      { etf: "TAN", issuer: "invesco", asOf: "2026-10-15", symbols: ["AAA"], sourceUrl: tan.funds.TAN!.url },
      { etf: "OZEM", issuer: "roundhill", asOf: "2026-10-15", symbols: ["BBB"], sourceUrl: "https://www.roundhillinvestments.com/assets/data/FilepointRoundhill.40RU.RU_Holdings_20261016.csv" },
      { etf: "DRNZ", issuer: "rex", asOf: "2026-10-15", symbols: ["CCC"], sourceUrl: m.funds.DRNZ!.url },
    ] }));
    const result = await refreshThemes(m, dir, download, async () => {}, { allowUnavailable });
    expect(requests).toBe(0);
    expect(result.sources).toEqual([]);
    expect(Object.keys(result.universes)).toEqual([]);
    for (const key of ["TAN", "OZEM", "DRNZ"]) expect(result.refreshErrors![key]).toContain("disabled by the terms review");
    expect(result.unsupportedThemes.combined).toContain("disabled by the terms review");
  }
});

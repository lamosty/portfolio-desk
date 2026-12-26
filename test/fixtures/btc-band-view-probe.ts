import { setSystemTime } from "bun:test";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
const now = new Date("2026-10-22T17:00:00Z"); setSystemTime(now);
const dir = generateDemoData(process.argv[2]!, now);
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "sources"); process.env.DESK_ENV_FILE = join(dir, "absent.env");
const { saveBandFit, writeBandPrivate } = await import("../../src/data/btc-band-state");
const { readBtcBandRuleView } = await import("../../src/data/btc-band-view");
const { lastAccountReading } = await import("../../src/data/account-readings");
const { flexPositions } = await import("../../src/data/flex");
const reading = lastAccountReading(flexPositions()?.account)!;
const fit = { fitSunday: "2026-10-18", sundayCloseUSD: 65000, fittedAt: "2026-10-19T06:00:00Z", weighted: false,
  bands: [5, 25, 75, 95].map((percentile, i) => ({ percentile, priceUSD: [60000, 70000, 90000, 120000][i]!, slope: 1, interceptCentered: 1, logDaysCenter: 1, observations: 2000, objective: 1, dualityGap: 0 })) };
const bandDir = join(dir, "btc-band-rule"); saveBandFit(bandDir, fit);
writeBandPrivate(join(bandDir, "ledger.json"), { version: 1, startsOn: "2025-02-03", baseCurrency: "EUR", saleCashBase: reading.netLiquidation * .02, entries: [] });
writeBandPrivate(join(bandDir, "current.json"), { version: 1, planId: "fictional-bitcoin-plan", fit, action: { kind: "none" }, noticeAt: null, delivery: null });
const { loadFirstPageInputs, composeFirstPage } = await import("../../src/web/first-page");
const tools = await import("../../src/tools");
const { withCachedData } = await import("../../src/data/access");
const inputs = await loadFirstPageInputs(tools, now);
inputs.prices = [...inputs.prices.filter(p => !["BTC", "BTC-USD"].includes(p.symbol)), { symbol: "BTC-USD", currency: "USD", price: 65000, at: now.toISOString(), source: "Synthetic", label: "Live" }];
const page = composeFirstPage(inputs, now), projection = inputs.standingPlans[0]!.bandRule!;
const compact = await withCachedData(() => tools.whatsNew({ peek: true }));
const full = await withCachedData(() => tools.whatsNew({ peek: true, detail: true }));
// @ts-expect-error Server-safe no-build browser renderer.
const { renderFirstPage } = await import("../../web/js/first.js");
const rendered = String(renderFirstPage(page));
const emptyValuation = readBtcBandRuleView("fictional-bitcoin-plan", { navBase: null, baseCurrency: "EUR", readingAt: null }, dir);
const wrongCurrency = readBtcBandRuleView("fictional-bitcoin-plan", { navBase: reading.netLiquidation, baseCurrency: "USD", readingAt: reading.fetchedAt }, dir);
console.log(JSON.stringify({ lines: projection.lines.length, fitDate: projection.fitDateText, cash: projection.saleCashPctPortfolio,
  currentPrice: page.bitcoin!.bandRule!.spot?.priceUSD, against: page.bitcoin!.bandRule!.spot?.againstText,
  boundedPreserves: compact.standingPlans[0]?.bandRule?.saleCashPctPortfolio === 2,
  fullPreserves: full.standingPlans[0]?.bandRule?.lines.length === 4,
  noMoneyFields: !/saleCashBase|navBase|baseCurrency/.test(JSON.stringify(projection)),
  missingValuation: emptyValuation?.saleCashPctPortfolio, wrongCurrency: wrongCurrency?.saleCashPctPortfolio,
  rendered: rendered.includes("refitted Sunday 18 October") && rendered.includes("5th $60,000") && rendered.includes("Sale cash 2.0% of your portfolio") && rendered.includes("7.1% below the 25th line") }));

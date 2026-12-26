import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Every reader of the saved account under one invented data folder and a fixed clock:
// "sites"   a reading of FICX on the 2031-06-02 session and that day's end-of-day statement holding FICY;
// "neither" no reading and no statement;
// "undated" only a statement without a date.
const mode = process.argv[2], dir = mkdtempSync(join(tmpdir(), "saved-account-book-"));
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "sources");
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ibkr: { account: "FICTIONAL", timeoutMs: 1000 }, bookDir: join(dir, "book"), benchmark: "FICB",
  marketdata: { dailyBudget: 0 } }));
const RealDate = Date, now = RealDate.parse("2031-06-03T12:00:00.000Z");
globalThis.Date = new Proxy(RealDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
let network = 0;
globalThis.fetch = (async () => { network++; throw new Error("Synthetic network forbidden"); }) as unknown as typeof fetch;
Bun.spawn = (() => { throw new Error("Synthetic external process forbidden"); }) as unknown as typeof Bun.spawn;
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { throw new Error("Synthetic broker offline"); } }));
const cfg = await import("../../src/config");
mock.module("../../src/config", () => ({ ...cfg, secret: () => undefined }));

const { keepAccountReading } = await import("../../src/data/account-readings");
const { savedAccountBook } = await import("../../src/data/account-book");
const { emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
initAgreements(dir, {
  ...emptyAgreementsStore("2031-06-02T12:00:00.000Z"),
  labels: [{ symbol: "FICZ", tag: "owner", label: "core", call: "Hold." }],
  pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
}, { actor: "test", source: "test", ownerWords: "Seed labels and pots", now: "2031-06-02T12:00:00.000Z" });
mkdirSync(join(dir, "flex"), { recursive: true });
const statement = (toDate: string) => writeFileSync(join(dir, "flex", "latest.xml"), `<FlexStatement accountId="FICTIONAL" fromDate="${toDate}" toDate="${toDate}" whenGenerated="${toDate || "20310602"};230000">`
  + `<AccountInformation accountId="FICTIONAL" currency="USD"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="500"/>`
  + `<OpenPosition symbol="FICY" assetCategory="STK" currency="USD" position="10" markPrice="30" positionValue="300" fxRateToBase="1"/></FlexStatement>`);
const held = (account: string, fetchedAt: string) => keepAccountReading({ account, fetchedAt, accounts: 1, baseCurrency: "USD", netLiquidation: 1000,
  totalCash: 600, fx: {}, positions: [{ symbol: "FICX", secType: "STK", currency: "USD", quantity: 50, marketPrice: 8, marketValue: 400, avgCost: 8, unrealizedPnl: 0 }],
  fills: [] });
if (mode === "sites") {
  held("FICTIONAL", "2031-06-02T15:00:00.000Z");
  // Newer, but another account's: the chooser must pass the mismatch warning to its caller.
  held("FICOTHER", "2031-06-02T16:00:00.000Z");
  statement("20310602");
  // An issuer-confirmed date for tomorrow lets results prep select the statement's holding.
  mkdirSync(join(dir, "earnings-confirmations"), { recursive: true });
  writeFileSync(join(dir, "earnings-confirmations", "FICY-2031Q2.json"), JSON.stringify({ symbol: "FICY", fiscal: "2031Q2", reportDate: "2031-06-04",
    reportTime: "unknown", sourceUrl: "https://issuer.example/results", recordedAt: "2031-06-01T12:00:00.000Z" }));
}
if (mode === "undated") statement("");

const attempt = async <T>(run: () => T | Promise<T>): Promise<T | { error: string }> => { try { return await run(); } catch (e) { return { error: (e as Error).message }; } };
const symbols = (rows: { symbol: string }[] = []) => [...new Set(rows.map(r => r.symbol))].sort();
const warnings: string[] = [];
const book = savedAccountBook(warnings);
const chooser = { kind: book?.kind ?? null, stamp: book?.stamp ?? null, symbols: symbols(book?.account.positions), warnings };

const { readPlayMoney } = await import("../../src/play-money");
const play = await attempt(() => { const p = readPlayMoney(dir);
  return { asOf: p.asOf, accountSource: p.accountSource ?? null, unlabelled: p.unlabelled.map(r => ({ symbol: r.symbol, pct: r.pct })) }; });

const { readLadder } = await import("../../src/ladder");
const ladder = await attempt(() => { const l = readLadder();
  return { readingAt: l.readingAt, accountSource: l.accountSource, holdings: symbols(l.lines.filter(x => x.kind === "holding")), flags: l.flags }; });

const { resultsConfirmationGaps } = await import("../../src/results-watch");
const results = await attempt(async () => { const r = await resultsConfirmationGaps(dir, "2031-06-03", 30, new AbortController().signal, { calendar: () => [] });
  return { missing: symbols(r.missing), warnings: r.warnings }; });

const { defaultChartUniverse } = await import("../../src/data/long-bars");
const universe = await attempt(async () => (await defaultChartUniverse()).symbols);

const { collectDailyPage } = await import("../../src/data/daily-page");
const daily = await attempt(async () => { const d = await collectDailyPage(new RealDate(now).toISOString());
  return { accountAt: d.accountAt ?? null, accountSource: d.accountSource ?? null, holdings: symbols(d.holdings) }; });

const { resultsPrepMain } = await import("../../scripts/results-prep");
const printed: string[] = [], log = console.log;
console.log = (...args: unknown[]) => { printed.push(args.join(" ")); };
const prepCode = await attempt(() => resultsPrepMain(["--dry-run"]));
console.log = log;
const prep = await attempt(() => { const p = JSON.parse(printed.at(-1) ?? "{}");
  return { code: prepCode, readingAt: p.readingAt ?? null, accountSource: p.accountSource ?? null, selected: symbols(p.selected), warnings: p.warnings ?? [] }; });

console.log(JSON.stringify({ chooser, play, ladder, results, universe, daily, prep, network }));
process.exit(0);

import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2], counterFile = process.argv[3];
const dir = mkdtempSync(join(tmpdir(), "standing-plan-source-"));
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "legacy");
const now = Date.parse("2032-01-08T12:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SYNTH", universesFile: "universes.json", ibkr: { account: "synthetic-book" } }));
writeFileSync(join(dir, "universes.json"), JSON.stringify({ universes: {} }));
const { emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
initAgreements(dir, emptyAgreementsStore(), { actor: "test", source: "synthetic fixture", ownerWords: "Synthetic empty store" });
const requiredIdentity = ["identity-match", "identity-mismatch", "identity-missing"].includes(mode!);
const plan = { planId: "synthetic-rule", name: "Synthetic rule", confirmedOn: "2031-12-01", firstWeek: "2032-01-05", instruments: [{ symbol: "SYNTH", currency: "EUR", ...(requiredIdentity ? { conId: 42 } : {}) }, { symbol: "OTHER", currency: "USD" }],
  scoreSymbol: "SYNTH", averageBars: 2, rankBars: 30, weekStartDay: 1, timeZone: "Europe/Berlin", weeklyBaseAmount: 75, currency: "EUR", goalValue: 12000,
  table: [{ min: 0, max: 100.0000001, ...(mode === "pause" ? { multiplier: 0 } : mode === "review" ? { instruction: "review a sale" } : { multiplier: 1 }) }], doneBand: [96, 104] };
const plans = mode === "duplicate-id" ? [plan, plan] : mode === "duplicate-legacy" ? [{ ...plan, planId: undefined }, { ...plan, planId: undefined }] : [plan];
writeFileSync(join(dir, "standing-plans.json"), JSON.stringify(plans));
const barDir = join(dir, "market-history"), legacyDir = join(dir, "legacy/data/market-history"); mkdirSync(barDir, { recursive: true }); mkdirSync(legacyDir, { recursive: true });
for (const [symbol, currency, close] of [["SYNTH", "EUR", 100], ["OTHER", "USD", 50]] as const) {
  const series = Array.from({ length: 50 }, (_, i) => ({ date: new NativeDate(Date.UTC(2031, 10, 19 + i)).toISOString().slice(0, 10), close,
    complete: true, volumeComplete: true, provenance: { source: "synthetic-collector", fetchedAt: "2032-01-07T23:00:00Z", adjustment: "splits", session: "regular", currency } }));
  writeFileSync(join(legacyDir, symbol.toLowerCase() + ".json"), JSON.stringify({ series: { TRADES: series } }));
  writeFileSync(join(barDir, symbol.toLowerCase() + ".json"), mode === "malformed-own" ? "{" : JSON.stringify({ series: { TRADES: series.map(b => mode === "raw-unknown" ? { date: b.date, close: b.close } : b) }, meta: { schemaVersion: 2, session: "regular", source: "synthetic-top-level" } }));
}
mkdirSync(join(dir, "account-readings")); mkdirSync(join(dir, "flex"));
const reading = { account: "synthetic-book", fetchedAt: "2032-01-08T11:00:00Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 400, fx: { USD: .8 },
  positions: [{ symbol: "SYNTH", ...(mode === "identity-match" ? { conId: 42 } : mode === "identity-mismatch" ? { conId: 43 } : {}), secType: "STK", currency: "EUR", quantity: 4, marketPrice: 100, marketValue: 400, avgCost: 100, unrealizedPnl: 0 },
    { symbol: "OTHER", secType: "STK", currency: "USD", quantity: 4, marketPrice: 50, marketValue: 200, avgCost: 50, unrealizedPnl: 0 }], fills: [] };
writeFileSync(join(dir, "account-readings", reading.fetchedAt.replaceAll(":", "-") + ".json"), JSON.stringify(reading));
const generatedAt = mode?.startsWith("future-") ? "20330101;120000" : mode?.startsWith("ambiguous-") ? "20320108;060000" : "2032-01-08T06:00:00Z";
const envelope = (body: string, through = "20320107") => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="synthetic-book" fromDate="20320105" toDate="${through}" currency="EUR" whenGenerated="${generatedAt}"><AccountInformation accountId="synthetic-book" currency="EUR"/>${body}</FlexStatement></FlexStatements></FlexQueryResponse>`;
const raw = `<Trade levelOfDetail="EXECUTION" accountId="synthetic-book" symbol="SYNTH" assetCategory="STK" currency="EUR" ${requiredIdentity ? 'conid="42"' : ""} quantity="5" tradePrice="15" buySell="${mode === "unknown-side" ? "UNKNOWN" : "BUY"}" ${["undated", "future-undated", "ambiguous-undated"].includes(mode!) ? "" : 'tradeDate="20320106"'} ibExecID="synthetic-execution"/>`;
writeFileSync(join(dir, "flex/latest.xml"), envelope(""));
writeFileSync(join(dir, "flex/trades-latest.xml"), envelope(`<Trades>${["zero", "future-zero", "ambiguous-zero"].includes(mode!) ? "" : raw}</Trades>`));
const calls = { broker: 0, network: 0 }, save = () => { if (counterFile) writeFileSync(counterFile, JSON.stringify(calls)); }; save();
globalThis.fetch = (async () => { calls.network++; save(); throw new Error("Synthetic source read forbids network"); }) as unknown as typeof fetch;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const access = await import("../../src/data/access");
const ibkr = await import("../../src/data/ibkr");
mock.module("../../src/data/ibkr", () => ({ ...ibkr, liveSnapshot: async () => { access.requireProviderAccess("IBKR"); calls.broker++; save(); throw new Error("Synthetic source read forbids broker"); } }));
const { standingPlans } = await import("../../src/standing-plans");
if (mode === "mcp") {
  const tools = await import("../../src/tools"), original = tools.whatsNew;
  mock.module("../../src/tools", () => ({ ...tools, whatsNew: (args: Parameters<typeof original>[0]) => access.withCachedData(() => original(args)) }));
  await import("../../src/server");
} else {
  const { savedBarEvidence, historyBars } = await import("../../src/data/bars");
  const notes: string[] = [];
  const plans = access.withCachedData(() => standingPlans(notes, new Date().toISOString(), { detail: true }));
  console.log(JSON.stringify({ plans, notes, raw: savedBarEvidence("SYNTH"), normalized: historyBars("SYNTH").at(-1), calls }));
}

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "standing-plan-pause-")), mode = process.argv[2];
const now = "2032-01-08T12:00:00Z", NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => NativeDate.parse(now) : Reflect.get(target, key) });
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "legacy");
process.env.DESK_ENV_FILE = join(root, "absent.env");
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SYNTH",
  universesFile: join(root, "universes.json"), archiveDir: join(root, "archive"), ibkr: { account: "synthetic-book" },
  dailyPage: { instruments: { SYNTH: { name: "Synthetic fund", kind: "fund", currency: "EUR" } } } }));
writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: {} }));
globalThis.fetch = (async () => { throw new Error("Synthetic fixture forbids network"); }) as unknown as typeof fetch;
const plan = {
  planId: "synthetic-rule", name: "Synthetic rule", confirmedOn: "2031-12-01", firstWeek: "2032-01-05",
  instruments: [{ symbol: "SYNTH", currency: "EUR", conId: 42 }], scoreSymbol: "SYNTH",
  averageBars: 2, rankBars: 30, weekStartDay: 1, timeZone: "Europe/Berlin", weeklyBaseAmount: 75, currency: "EUR",
  table: [{ min: 0, max: 100.0000001, multiplier: 1 }], doneBand: [96, 104],
};
const plans = [plan, { ...plan, planId: "synthetic-unmapped", name: "Synthetic unmapped rule", scoreSymbol: "UNMAPPED" }];
writeFileSync(join(root, "standing-plans.json"), JSON.stringify(plans));
mkdirSync(join(root, "market-history"));
for (const symbol of ["synth", "unmapped"]) writeFileSync(join(root, `market-history/${symbol}.json`), JSON.stringify({ series: { TRADES:
  Array.from({ length: 50 }, (_, i) => ({ date: new Date(Date.UTC(2031, 10, 19 + i)).toISOString().slice(0, 10),
    close: 100, complete: true, volumeComplete: true, provenance: { source: "synthetic-collector", fetchedAt: "2032-01-07T23:00:00Z",
      adjustment: "splits", session: "regular", currency: "EUR" } })) } }));
if (mode !== "paused-no-reading") {
  mkdirSync(join(root, "account-readings"));
  writeFileSync(join(root, "account-readings/2032-01-08T11-00-00Z.json"), JSON.stringify({
    account: "synthetic-book", fetchedAt: "2032-01-08T11:00:00Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 10000,
    totalCash: 400, fx: {}, positions: [], fills: [],
  }));
}
mkdirSync(join(root, "flex"));
const envelope = '<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="synthetic-book" fromDate="20320105" toDate="20320107" currency="EUR" whenGenerated="2032-01-08T06:00:00Z"><AccountInformation accountId="synthetic-book" currency="EUR"/><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>';
writeFileSync(join(root, "flex/latest.xml"), envelope); writeFileSync(join(root, "flex/trades-latest.xml"), envelope);
const { emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
initAgreements(root, { ...emptyAgreementsStore(now), standingPlanOverrides: mode === "normal" ? [] : plans.map(p => ({
  planId: p.planId, tag: "owner" as const, status: "paused" as const, since: mode === "future" ? "2032-01-12" : "2032-01-05",
  words: "Pause the fictional plan", source: "synthetic chat",
})) }, { actor: "test", source: "synthetic-init", ownerWords: "Pause the fictional plan", now });
const { standingPlans } = await import("../../src/standing-plans");
const { pagePlan } = await import("../../src/data/daily-page");
const { emptyDailyPage, renderDailyPage } = await import("../../src/daily-page");
const notes: string[] = [], p = standingPlans(notes, now, { dataDir: root })[0]!;
if (!p) throw new Error(notes.join("; "));
const page = pagePlan(p, { name: "Synthetic fund", kind: "fund", currency: "EUR" });
const data = { ...emptyDailyPage(now), accountAt: now, plan: page };
const html = renderDailyPage(data, { version: 3, currentDecisionIds: [], planId: plan.planId });
const section = html.split('<section class="btc"')[1]!.split("</section>")[0];
const { planData } = await import("../../src/web/pages-data");
(globalThis as any).window = { addEventListener() {} };
// @ts-expect-error Pure browser renderer has no build step.
const { renderPlan } = await import("../../web/js/site-pages.js");
const webData = planData(), el = { innerHTML: "" };
renderPlan(el, webData, null);
console.log(JSON.stringify({ week: p.thisWeek, page, section, webPlans: webData.standingPlans, webSection: el.innerHTML }));

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { mock } from "bun:test";
const mode = process.argv[2] ?? "normal", fixed = Date.parse(mode === "event-following" ? "2027-04-10T06:00:00Z" : mode === "monday-bought" ? "2027-04-12T15:04:00Z" : mode.startsWith("monday") ? "2027-04-12T06:00:00Z" : mode === "option-bid" || mode === "option-quote-conflict" || mode === "sale-unverified-trigger" ? "2027-04-09T15:04:00Z" : "2027-04-09T06:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [fixed]), get: (target, key) => key === "now" ? () => fixed : Reflect.get(target, key) });
const root = mkdtempSync(join(tmpdir(), "page-source-")); process.env.DESK_DATA_DIR = root; process.env.OML_DIR = join(root, "absent");
const files: string[] = [], save = (name: string, value: unknown) => { const p = join(root, name); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, JSON.stringify(value)); files.push(p); };
const cfg = { timeZone: "Europe/Berlin", ibkr: { account: "synthetic-book" }, benchmark: "INDEX", universesFile: "universes.json", dailyPage: { ...(mode === "plan-config" || mode === "plan-mismatch" ? { planId: "synthetic-rule" } : {}), instruments: {
  SYNTH: { name: "Invented Company", kind: "company", currency: "USD", venue: "NYSE" }, INDEX: { name: "Invented index fund", kind: "fund", currency: "USD", venue: "ARCA" },
  ASSET: { name: "Invented asset", kind: "fund", currency: "USD", venue: "ARCA" } } } };
if (mode === "config-missing" || mode === "config-holding-missing") delete (cfg.dailyPage.instruments as any).SYNTH;
if (mode === "config-fund-missing") delete (cfg.dailyPage.instruments as any).INDEX;
if (mode === "config-plan-missing") delete (cfg.dailyPage.instruments as any).ASSET;
if (mode === "config-kind") (cfg.dailyPage.instruments.SYNTH as any).kind = "other";
if (mode === "config-currency") cfg.dailyPage.instruments.SYNTH.currency = "invalid";
if (mode === "config-name") cfg.dailyPage.instruments.SYNTH.name = "";
if (mode === "config-venue") (cfg.dailyPage.instruments.SYNTH as any).venue = 42;
if (mode === "plan-index" || mode === "dip-breadth-calendar" || mode === "dip-breadth-lagged-fund" || mode === "dip-breadth-stale") cfg.benchmark = "ASSET";
if (mode === "sale-many") (cfg.dailyPage.instruments as any).EXTRA = { name: "Invented fourth fund", kind: "fund", currency: "USD", venue: "ARCA" };
save("desk.config.json", cfg); save("universes.json", { universes: { synthetic: ["SYNTH", "INDEX"], inverse: ["IGNORED"] } });
if (mode === "breadth-sparse") save("universes.json", { universes: { synthetic: ["SYNTH", "INDEX", "ASSET", ...Array.from({ length: 997 }, (_, i) => "MISSING" + i)] } });
if (mode === "dip-breadth-calendar") save("universes.json", { universes: { synthetic: ["SYNTH", "INDEX", "ASSET"] } });
if (mode === "dip-breadth-lagged-fund" || mode === "dip-breadth-no-fund-date" || mode === "dip-breadth-stale") save("universes.json", { universes: { synthetic: ["SYNTH", "ASSET"] } });
const { expectedPageWindow } = await import("../../src/calc/page-close-evidence");
const dates = expectedPageWindow("2027-04-08", 300)!;
for (const symbol of ["SYNTH", "INDEX", "ASSET"]) {
  let rows = dates.map((date, i) => ({ date, open: 100 + i / 100, high: 101 + i / 100, low: 99 + i / 100, close: 100 + i / 100,
    complete: true, volume: 1000, volumeComplete: true, provenance: { source: "synthetic", fetchedAt: "2027-04-08T22:00:00Z", adjustment: "split-adjusted price; dividends unadjusted", session: "regular", currency: "USD" } }));
  if (symbol === "SYNTH" && mode === "missing-middle") rows.splice(-2, 1);
  if (symbol === "SYNTH" && mode === "unknown-close") delete (rows.at(-1)! as any).complete;
  if (symbol === "SYNTH" && mode === "lagged") rows.pop();
  if (symbol === "INDEX" && mode === "dip-unknown") delete (rows.at(-1)! as any).complete;
  if (symbol === "INDEX" && mode === "dip-currency") rows.at(-1)!.provenance.currency = "EUR";
  if (symbol === "INDEX" && mode === "dip-calendar") (rows.at(-1)!.provenance as any).calendar = "venue_unverified";
  if (symbol === "INDEX" && mode.startsWith("sale-unverified")) for (const row of rows) { (row.provenance as any).calendar = "venue_unverified"; row.provenance.source = "marketdata"; }
  if (symbol === "INDEX" && mode === "sale-missing") for (const row of rows) delete (row as any).complete;
  if (symbol === "INDEX" && mode === "sale-partial-latest") rows.at(-1)!.complete = false;
  if (symbol === "SYNTH" && ["exit-missing-close", "exit-skipped-missing-close"].includes(mode)) for (const row of rows) delete (row as any).complete;
  if (symbol === "SYNTH" && mode === "exit-touch-date") rows.at(-1)!.low = 95;
  if (symbol === "INDEX" && mode === "dip-breadth-calendar") {
    // A foreign fund can trade on a US holiday and have a lagged latest close.
    rows.pop(); rows.push({ ...rows.at(-1)!, date: "2027-02-15" });
    rows.sort((a, b) => a.date.localeCompare(b.date));
  }
  if (symbol === "INDEX" && mode === "dip-breadth-lagged-fund" || mode === "dip-breadth-stale") rows.pop();
  save("market-history/" + symbol.toLowerCase() + ".json", { symbol, series: { TRADES: rows } });
}
const reading = { account: "synthetic-book", fetchedAt: mode.startsWith("monday") ? "2027-04-12T05:00:00Z" : "2027-04-09T05:00:00Z", accounts: 1, baseCurrency: "USD", netLiquidation: 10000, totalCash: 7000, fx: {}, fills: [],
  positions: [ { symbol: "SYNTH", conId: 42, primaryExchange: "NYSE", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 },
    { symbol: "INDEX", conId: 43, primaryExchange: "ARCA", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 },
    { symbol: "ASSET", conId: 44, primaryExchange: "ARCA", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 } ] };
if (mode.startsWith("dip-")) { reading.positions = reading.positions.filter(p => p.symbol !== "INDEX"); reading.totalCash = 8000; }
save("account-readings/" + reading.fetchedAt.replaceAll(":", "-") + ".json", reading);
if (mode === "owned-unknown") {
  const legacy = JSON.parse(readFileSync(join(root, "market-history", "synth.json"), "utf8"));
  process.env.OML_DIR = join(root, "legacy"); save("legacy/data/market-history/synth.json", legacy);
  for (const row of legacy.series.TRADES) delete row.complete;
  save("market-history/synth.json", legacy);
}
const { normalizeDecision } = await import("../../src/price-watch-model");
let idea = normalizeDecision({ id: "synthetic-head", createdAt: "2027-04-08T15:00:00Z", source: "interactive", symbol: "SYNTH", action: "buy", direction: "long", horizonDays: 30,
  thesis: "Synthetic proposal.", sizePctNav: 4, entryMin: 95, entryMax: mode === "agreed-stale" ? 104 : 102, ...(mode !== "no-stage" && !mode.startsWith("dip-") && !mode.startsWith("book-") ? { stageFraction: .5 } : {}) }, undefined);
if (mode === "agreed-stale") idea = normalizeDecision({ ...idea, watchIdentity: undefined, createdAt: "2027-04-08T16:00:00Z", ownerAgreement: { agreedAt: "2027-04-08T15:30:00Z", words: "Use those exact terms.", evidence: { kind: "telegram", reference: "synthetic-retained", digest: "1".repeat(64) } } }, idea, () => {});
let planPredecessor: typeof idea | undefined;
if (mode === "selection-owner") idea = { ...idea, origin: "owner" };
if (mode.startsWith("selection-bought") || mode === "selection-post-unbought") idea = { ...idea, origin: "x:@synthetic", deskView: "act" };
if (mode === "selection-bought-sale" || mode === "selection-bought-trim") idea = { ...idea,
  action: mode === "selection-bought-sale" ? "sell" : "trim", direction: "short", entryMin: undefined, entryMax: undefined, watchIdentity: undefined };
if (mode === "selection-bought-add") idea = { ...idea, action: "add" };
if (mode === "selection-bought-option-put" || mode === "selection-bought-option-calls") idea = { ...idea,
  action: mode === "selection-bought-option-put" ? "buy put" : "buy calls", legs: [] };
if (mode === "selection-bought-option-history") {
  planPredecessor = { ...idea, id: "synthetic-option", action: "buy put", createdAt: "2027-04-08T14:45:00Z" };
  idea = { ...idea, amends: planPredecessor.id };
}
if (mode.startsWith("selection-bought")) {
  const cardAt = "2027-04-08T15:15:00Z";
  writeFileSync(join(root, "bet-cards.jsonl"), JSON.stringify({ status: "computed", symbol: "SYNTH", timestamp: cardAt, inputs: { position: { kind: "shares" } } }) + "\n");
  files.push(join(root, "bet-cards.jsonl")); mkdirSync(join(root, "notes"));
  const file = join(root, "notes", "bought.md");
  const linkedIds = mode.startsWith("selection-bought-linked-") ? ["synthetic-head", "unrelated-research"] : ["synthetic-head"];
  writeFileSync(file, '---\ntitle: "Synthetic choice"\ncreatedAt: 2027-04-08T15:30:00Z\nsource: interactive\n' + (mode === "selection-bought-ambiguous" ? "" : 'ideaIds: ' + JSON.stringify(linkedIds) + '\n') + 'betCardChoice: ' + JSON.stringify({ symbol: "SYNTH", cardAt, choice: "bought", choiceAt: "2027-04-08T15:25:00Z" }) + '\n---\nI bought this idea.\n'); files.push(file);
  if (mode === "selection-bought-skipped") {
    const correction = join(root, "notes", "skipped.md");
    writeFileSync(correction, '---\ntitle: "Synthetic correction"\ncreatedAt: 2027-04-08T15:40:00Z\nsource: interactive\nbetCardChoice: ' + JSON.stringify({ symbol: "SYNTH", cardAt, choice: "skipped", choiceAt: "2027-04-08T15:35:00Z" }) + '\n---\nCorrection: I skipped this idea.\n'); files.push(correction);
  }
}
if (mode === "waiting-inherited") {
  planPredecessor = { ...idea, entryCondition: "Synthetic results confirmed" };
  idea = { ...idea, id: "amended-waiting", amends: idea.id, watchIdentity: undefined, createdAt: "2027-04-08T16:00:00Z", entryMin: undefined, entryMax: undefined, stageFraction: undefined };
}
if (mode.startsWith("exit-")) {
  idea = normalizeDecision({ ...idea, watchIdentity: undefined, origin: "desk", action: "hold", exitPrice: 90,
    entryMin: undefined, entryMax: undefined }, undefined);
  if (["exit-current", "exit-equal", "exit-skipped", "exit-waiting", "exit-post-unjudged", "exit-post-act", "exit-sale-long", "exit-owner"].includes(mode))
    idea = { ...idea, exitPrice: mode === "exit-equal" ? 102.99 : 110 };
  if (mode === "exit-skipped") idea = { ...idea, origin: "x:@synthetic", deskView: "skip" };
  if (mode === "exit-skipped-missing-close") idea = { ...idea, origin: "x:@synthetic", deskView: "skip", exitPrice: 110 };
  if (mode === "exit-option") idea = { ...idea, exitPrice: 110, legs: [{ action: "buy", right: "call", strike: 100, price: 5 }] };
  if (mode === "exit-waiting") idea = { ...idea, deskView: "wait" };
  if (mode === "exit-post-unjudged" || mode === "exit-post-act") idea = { ...idea, origin: "post:synthetic", ...(mode === "exit-post-act" ? { deskView: "act" } : {}) };
  if (mode === "exit-owner") idea = { ...idea, origin: "owner" };
  if (mode === "exit-sale-long") idea = { ...idea, action: "sell", direction: "long" };
  if (mode === "exit-sale-short") idea = { ...idea, action: "sell", direction: "short" };
  if (mode === "exit-older" || mode === "exit-cleared") {
    planPredecessor = { ...idea, id: "old-independent-buy", action: "buy", exitPrice: 110 };
    idea = { ...idea, createdAt: "2027-04-08T16:00:00Z", ...(mode === "exit-cleared" ? { exitPrice: undefined } : {}) };
  }
  if (mode === "exit-amended") {
    planPredecessor = { ...idea, id: "previous-exit", exitPrice: 110 };
    idea = { ...idea, amends: planPredecessor.id, createdAt: "2027-04-08T16:00:00Z" };
  }
  if (mode === "exit-close-equal") idea = { ...idea, exitBasis: "close", exitPrice: 102.99 };
  if (["exit-current", "exit-equal", "exit-owner", "exit-post-act", "exit-book-expired-fallback", "exit-touch-date"].includes(mode))
    idea = { ...idea, createdAt: "2027-04-06T15:00:00Z", ...(mode === "exit-touch-date" ? { exitPrice: 100 } : {}) };
  if (mode === "exit-journal-expired") idea = { ...idea, exitUntil: "2027-04-08", exitPrice: 110 };
  if (mode.startsWith("exit-book-")) {
    idea = { ...idea, exitPrice: mode === "exit-book-wins" || mode === "exit-book-expired-fallback" ? 110 : 90 };
    if (mode === "exit-book-undated") idea = { ...idea, exitPrice: 110, exitBasis: "close" };
    if (mode === "exit-book-double") idea = { ...idea, exitPrice: 110, exitBasis: "close", exitUntil: "2027-04-09" };
    if (mode === "exit-book-cancelled") {
      planPredecessor = { ...idea, id: "cancelled-original", exitPrice: 110, exitBasis: "close", exitUntil: "2027-04-09" };
      idea = { ...idea, id: "cancelled-exit", amends: planPredecessor.id, action: "cancelled plan", createdAt: "2027-04-08T16:00:00Z" };
    }
    const level = { id: "lvl-exit-0", tag: "owner" as const, kind: (mode === "exit-book-waiting-buy" ? "alert" : "sell-line") as "alert" | "sell-line",
      symbol: "SYNTH", op: (mode === "exit-book-above" ? "above" : "below") as "above" | "below", level: mode === "exit-book-wins" ? 90 : 110,
      basis: "close" as const, note: mode === "exit-book-waiting-buy" ? "Waiting buy reached: Invented Company at $64" : "Invented Company sell line",
      ...(mode === "exit-book-undated" ? {} : { until: mode.startsWith("exit-book-expired") ? "2027-04-08" : "2027-04-09" }) };
    const { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
    const lines = mode === "exit-book-double" ? [level, { ...level, id: "lvl-exit-1", level: 90 }] : [level];
    initAgreements(root, { ...emptyAgreementsStore("2027-04-08T12:00:00Z"), levels: lines }, { actor: "test", source: "test", ownerWords: "Seed exit levels", now: "2027-04-08T12:00:00Z" });
    files.push(join(root, AGREEMENTS_FILE));
  }
}
if (mode.startsWith("sale-")) idea = normalizeDecision({ ...idea, id: "synthetic-sale", symbol: mode === "sale-company" ? "SYNTH" : "INDEX",
  watchIdentity: undefined, action: mode === "sale-company" ? "trim" : "sell", direction: "short", origin: "desk", stageFraction: undefined,
  entryMin: undefined, entryMax: undefined }, undefined);
if (mode === "sale-owner-agreed") {
  planPredecessor = normalizeDecision({ ...idea, entryMin: 90 }, undefined);
  idea = normalizeDecision({ ...planPredecessor, id: "agreed-sale", amends: planPredecessor.id, createdAt: "2027-04-08T16:00:00Z",
    ownerAgreement: { agreedAt: "2027-04-08T15:30:00Z", words: "Sell this size.", evidence: { kind: "telegram", reference: "synthetic-retained", digest: "1".repeat(64) } } }, planPredecessor, () => {});
}
if (mode === "plan-agreed-root") {
  planPredecessor = idea;
  idea = normalizeDecision({ ...idea, watchIdentity: undefined, id: "synthetic-amendment", amends: idea.id, createdAt: "2027-04-08T16:00:00Z" }, planPredecessor);
}
if (mode.startsWith("plan-agreed-") || mode === "sale-book-agreed") {
  const step = { id: "synthetic-step", tag: "owner" as const, title: "Buy Invented Company", date: "2027-04-15", condition: "At the agreed price",
    state: (mode.endsWith("done") ? "done" : "waiting") as "done" | "waiting", ...(mode.endsWith("no-date") ? {} : { agreed: "2027-04-08" }),
    ...(mode.endsWith("unlinked") ? {} : { ideaId: mode.endsWith("wrong-id") ? "another-idea" : mode.endsWith("root") ? planPredecessor!.id : idea.id }) };
  const { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
  initAgreements(root, { ...emptyAgreementsStore("2027-04-08T12:00:00Z"), plan: [step] }, { actor: "test", source: "test", ownerWords: "Seed plan step", now: "2027-04-08T12:00:00Z" });
  files.push(join(root, AGREEMENTS_FILE));
}
if (mode.startsWith("book-")) {
  if (mode.startsWith("book-agreed-")) idea = normalizeDecision({ ...idea, watchIdentity: undefined, createdAt: "2027-04-08T16:00:00Z",
    ownerAgreement: { agreedAt: "2027-04-08T15:30:00Z", words: "Use those exact terms.", evidence: { kind: "telegram", reference: "synthetic-retained", digest: "1".repeat(64) } } }, idea, () => {});
  const level = { id: "lvl-book-0", tag: "owner" as const, kind: "alert" as const,
    symbol: mode.endsWith("wrong-symbol") ? "OTHER" : "SYNTH", op: (mode.endsWith("wrong-op") ? "above" : "below") as "above" | "below",
    level: mode.endsWith("wrong-level") ? 101 : 102, basis: "touch" as const, note: "Synthetic ping.",
    ...(mode.endsWith("undated") ? {} : { until: mode.endsWith("expired") ? "2027-04-08" : mode.endsWith("today") ? "2027-04-09" : "2027-04-10" }) };
  const { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
  initAgreements(root, { ...emptyAgreementsStore("2027-04-08T12:00:00Z"), levels: [level] }, { actor: "test", source: "test", ownerWords: "Seed level", now: "2027-04-08T12:00:00Z" });
  files.push(join(root, AGREEMENTS_FILE));
}
if (mode.startsWith("share-")) idea = normalizeDecision({ ...idea, watchIdentity: undefined, orderIntent: { kind: "limit", side: "buy",
  price: mode === "share-above" ? 110 : mode === "share-below" ? 94 : mode === "share-lower" ? 95 : mode === "share-upper" ? 102 : 101,
  currency: "USD", unit: "share", validUntil: "2027-04-15", state: mode === "share-withdrawn" ? "withdrawn" : "open" } }, undefined);
if (mode.startsWith("event-")) {
  mkdirSync(join(root, "notes")); const file = join(root, "notes", "research.md");
  writeFileSync(file, '---\ntitle: "Synthetic research"\ncreatedAt: 2027-04-08T10:00:00Z\nsource: background\njob: research\nrunId: "11111111-1111-1111-1111-111111111111"\nrevision: 1\nsymbols: ["SYNTH"]\nsources: []\n---\nA synthetic open results question.\n'); files.push(file);
  const { noteInputWitness } = await import("../../src/idea-journal");
  idea = normalizeDecision({ ...idea, watchIdentity: undefined, discussions: [{ kind: "earnings_question", state: "open", sourceNote: noteInputWitness(root, { file: "research.md", revision: 1 }, fixed)! }] }, undefined);
  const reportTime = mode === "event-unresolved-before-open" ? "before market open" : mode === "event-unresolved-unknown" || mode === "event-ambiguous-unknown" ? "unknown" : "after market close";
  const issuerTime = mode === "event-unresolved-before-open" ? "6:45 a.m." : mode.startsWith("event-unresolved-") ? "3:15 p.m." : mode === "event-same" || mode.startsWith("event-ambiguous") ? "16:00" : "18:00";
  const issuerTimeZone = mode.startsWith("event-unresolved-") ? "Invented zone" : mode.startsWith("event-ambiguous") ? "CET" : "America/New_York";
  save("earnings-confirmations/SYNTH-2027Q1.json", { symbol: "SYNTH", fiscal: "2027Q1", reportDate: mode === "event-outside" ? "2027-04-24" : "2027-04-09", reportTime,
    issuerTime, issuerTimeZone, sourceUrl: "https://example.test/issuer", recordedAt: "2027-04-08T15:00:00.000Z" });
}
let optionIdea: any;
if (mode.startsWith("option-")) {
  const { contractEvidence } = await import("./option-contract-evidence");
  const optionSymbol = "SYNTH270716P00045000", resolution = contractEvidence(optionSymbol, "2027-04-08T22:00:00Z");
  if (mode === "option-currency") resolution.option.contract.currency = "EUR";
  save("cache/ibkr-market/1111111111111111111111111111111111111111.json", { value: [{ optionSymbol, resolution }] });
  if (mode === "option-bid" || mode === "option-quote-conflict") {
    const at = "2027-04-09T15:03:00Z", value: any = { symbol: "SYNTH", optionSymbol, bid: 1.9, ask: 2, underlyingPrice: 100, source: "ibkr", marketDataType: 1,
      fieldSources: { bid: "ibkr", ask: "ibkr", underlyingPrice: "ibkr" }, fieldTimes: { bid: at, ask: at, underlyingPrice: at } };
    if (mode === "option-quote-conflict") value.contractBasis = { currency: "EUR" };
    save("cache/ibkr-market/" + createHash("sha1").update("option:" + optionSymbol).digest("hex") + ".json", { at: Date.parse(at), value });
  }
  optionIdea = normalizeDecision({ id: "option-intent", createdAt: "2027-04-08T15:00:00Z", source: "interactive", symbol: "SYNTH", action: "sell puts", direction: "long", horizonDays: 120,
    sizePctNav: mode === "option-size" ? 80 : mode === "option-risk" ? 86 : 90, stageFraction: .5, contracts: 1, expiry: "2027-07-16", legs: [{ action: "sell", right: "put", strike: 45, price: 3 }], thesis: "Synthetic option intent.",
    orderIntent: { kind: "limit", side: "sell", price: 2, currency: "USD", unit: "option_premium_unit", validUntil: "2027-07-16", state: "open" } }, undefined);
}
const fund = normalizeDecision({ id: "owner-fund-target", createdAt: "2027-04-08T15:00:00Z", source: "interactive", origin: "owner", symbol: "INDEX", action: "buy", direction: "long", horizonDays: 30, entryMax: 88, thesis: "Synthetic owner fund target." }, undefined);
const chain = mode === "stale-head" ? [idea, normalizeDecision({ ...idea, watchIdentity: undefined, id: "amendment", amends: idea.id, createdAt: "2027-04-08T16:00:00Z" }, idea)] : planPredecessor ? [planPredecessor, idea] : mode === "exit-book-standalone" ? [] : [idea];
if (mode === "selection-bought-option-later") {
  const option = { ...idea, id: "later-option", amends: idea.id, action: "buy put", createdAt: "2027-04-08T16:00:00Z", watchIdentity: undefined };
  idea = { ...idea, id: "returned-shares", amends: option.id, createdAt: "2027-04-08T17:00:00Z", watchIdentity: undefined };
  chain.push(option, idea);
}
if (mode === "selection-index") chain.push(normalizeDecision({ ...idea, id: "newer-buy", createdAt: "2027-04-08T16:00:00Z", watchIdentity: undefined }, undefined));
if (["selection-owner", "selection-post", "sale-carried"].includes(mode) || mode.startsWith("selection-bought")) chain.push(normalizeDecision({ ...idea,
  id: "unrelated-research", amends: undefined, rootId: undefined, legs: undefined,
  origin: mode === "selection-owner" || mode.startsWith("selection-bought") ? "desk" : "x:@other", deskView: "act", action: "buy", direction: "long",
  symbol: mode === "selection-bought-linked-other-symbol" ? "INDEX" : idea.symbol,
  createdAt: mode.startsWith("selection-bought-linked-") && mode !== "selection-bought-linked-future" ? "2027-04-08T14:55:00Z"
    : mode === "selection-bought-ambiguous" ? "2027-04-08T15:05:00Z" : "2027-04-08T16:00:00Z", watchIdentity: undefined }, undefined));
if (mode === "selection-index" || mode === "config-missing" || mode === "config-fund-missing") chain.push(fund);
if (mode === "sale-many") for (const symbol of ["ASSET", "SYNTH", "EXTRA"]) chain.push(normalizeDecision({ ...idea, symbol, id: "sale-" + symbol, watchIdentity: undefined }, undefined));
if (mode.startsWith("dip-")) chain.push(fund);
if (mode === "future-head") chain.push(normalizeDecision({ id: "future-head", createdAt: "2027-04-08T15:00:00Z", source: "background", symbol: "HG=F", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic futures idea." }, undefined));
if (mode === "dip-withdrawn") chain.push(normalizeDecision({ ...fund, watchIdentity: undefined, id: "withdrawn-target", amends: fund.id, action: "withdrawn", createdAt: "2027-04-08T16:00:00Z" }, fund));
writeFileSync(join(root, "ideas.jsonl"), mode === "exit-book-corrupt" ? "{invalid record}\n" :
  [...chain, ...(optionIdea ? [optionIdea] : [])].map(i => JSON.stringify(i) + "\n").join("")); files.push(join(root, "ideas.jsonl"));
save("standing-plans.json", [{ planId: "synthetic-rule", name: "Synthetic weekly rule", confirmedOn: "2026-12-01", firstWeek: "2027-04-05", instruments: [{ symbol: "ASSET", currency: "USD", conId: 44 }],
  scoreSymbol: "ASSET", averageBars: 2, rankBars: 30, weekStartDay: 1, timeZone: "Europe/Berlin", weeklyBaseAmount: 80, currency: "USD", goalValue: 5000,
  table: [{ min: 0, max: 100.0000001, multiplier: 1 }], doneBand: [96, 104] }]);
mkdirSync(join(root, "flex"));
let xml = '<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="synthetic-book" fromDate="20270405" toDate="20270408" currency="USD" whenGenerated="20270409;050000"><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>';
if (mode === "monday-bought") xml = xml.replace('fromDate="20270405"', 'fromDate="20270412"').replace('toDate="20270408"', 'toDate="20270412"').replace('whenGenerated="20270409;050000"', 'whenGenerated="2027-04-12T15:03:00Z"').replace('<Trades/>', '<Trades><Trade accountId="synthetic-book" symbol="ASSET" currency="USD" assetCategory="STK" conid="44" levelOfDetail="EXECUTION" tradeDate="20270412" buySell="BUY" quantity="1" tradePrice="80"/></Trades>');
writeFileSync(join(root, "flex", "trades-latest.xml"), xml); files.push(join(root, "flex", "trades-latest.xml"));
// The dates section needs two events. A legacy FRED file cannot supply the second.
save("cache/earnings/SYNTH.json", { fetchedAt: "2027-04-08T22:00:00Z", rows: [{ fiscal: "2027Q1", reportDate: "2027-04-14" },
  ...(mode.startsWith("event-") ? [{ fiscal: "2027Q2", reportDate: "2027-04-22" }] : [])] });
save("cache/fred/releasedates102027040920270424.json", { at: Date.parse("2027-04-08T22:00:00Z"), data: [{ release_id: 10, date: "2027-04-13" }] });
const { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
if (!files.includes(join(root, AGREEMENTS_FILE))) {
  initAgreements(root, emptyAgreementsStore(), { actor: "test", source: "synthetic fixture", ownerWords: "Synthetic empty store" });
  files.push(join(root, AGREEMENTS_FILE));
}
const calls = { network: 0, broker: 0 };
globalThis.fetch = (async () => { calls.network++; throw new Error("No synthetic source network."); }) as unknown as typeof fetch;
const ibkr = await import("../../src/data/ibkr"); mock.module("../../src/data/ibkr", () => ({ ...ibkr, liveSnapshot: async () => { calls.broker++; throw new Error("No synthetic source broker."); }, withIBKRClient: async () => { calls.broker++; throw new Error("No synthetic source broker."); } }));
const hash = () => Object.fromEntries(files.map(f => [f, createHash("sha256").update(readFileSync(f)).digest("hex")])), before = hash();
const { collectDailyPage } = await import("../../src/data/daily-page"), { renderDailyPage } = await import("../../src/daily-page");
try {
  const hand = { version: 3 as const, currentDecisionIds: [idea.id, ...(optionIdea ? [optionIdea.id] : []), ...(mode.startsWith("dip-") && mode !== "dip-breadth-no-fund-date" ? [fund.id] : [])], ...(mode !== "plan-missing" && mode !== "plan-config" ? { planId: mode === "plan-mismatch" ? "other-plan" : "synthetic-rule" } : {}),
    ...(mode !== "no-stage" ? { actions: [{ source: { kind: "idea" as const, decisionId: idea.id }, verb: "buy the first half", why: "The next results can change it." }] } : {}) };
  if (mode === "selection-index" || mode === "config-missing" || mode === "config-fund-missing") hand.currentDecisionIds.unshift(fund.id);
  if (mode.startsWith("exit-") || mode === "config-holding-missing") hand.currentDecisionIds = [];
  if (mode.startsWith("sale-")) hand.actions = [{ source: { kind: "idea", decisionId: idea.id }, verb: "sell at the open", why: "This funds the better opportunity." }];
  if (mode === "sale-many") {
    hand.currentDecisionIds.push("sale-ASSET", "sale-SYNTH", "sale-EXTRA");
    hand.actions!.push(...["sale-SYNTH", "sale-EXTRA"].map(decisionId => ({ source: { kind: "idea" as const, decisionId }, verb: "sell at the open", why: "This funds the better opportunity." })));
  }
  const data = await collectDailyPage(new Date().toISOString(), hand); if (mode.startsWith("monday")) delete hand.actions;
  if (mode === "share-above" || mode === "share-below" || mode === "share-withdrawn") delete hand.actions;
  if (mode === "selection-owner") delete hand.actions;
  if (mode === "config-holding-missing") delete hand.actions;
  if (mode.startsWith("dip-")) delete hand.actions;
  if (mode.startsWith("book-")) delete hand.actions;
  if (mode.startsWith("exit-") || mode === "waiting-inherited") delete hand.actions;
  const html = mode.startsWith("monday") || mode.startsWith("option-") || mode === "owned-unknown" || mode === "agreed-stale" ? null : renderDailyPage(data, hand);
  let triggerProbe;
  if (mode === "sale-unverified-trigger") {
    const { closePackets } = await import("../../src/price-watch-model"), { savedPageHistory } = await import("../../src/data/bars"), { pageCloseEvidence } = await import("../../src/calc/page-close-evidence");
    const proposal = normalizeDecision({ ...idea, id: "close-watch", watchIdentity: undefined, action: "market_watch", marketWatch: { kind: "close_below", levels: [110], eventUntil: "2027-04-15", deliveryPolicy: "next_regular_close", currency: "USD", adjustment: "splits" } }, undefined);
    const watcher = normalizeDecision({ ...proposal, id: "agreed-close-watch", createdAt: "2027-04-08T16:00:00Z",
      ownerAgreement: { agreedAt: "2027-04-08T15:30:00Z", words: "Watch this close.", evidence: { kind: "telegram", reference: "synthetic-retained", digest: "1".repeat(64) } } }, proposal, () => {});
    const rows = JSON.parse(readFileSync(join(root, "market-history/index.json"), "utf8")).series.TRADES;
    triggerProbe = { completed: pageCloseEvidence(savedPageHistory("INDEX"), cfg.dailyPage.instruments.INDEX as any, reading.positions[1], new Date().toISOString()).completed,
      unverified: closePackets(watcher, rows, fixed, "page", "page").length,
      verifiedControl: closePackets(watcher, rows.map((r: any) => ({ ...r, provenance: { ...r.provenance, calendar: undefined } })), fixed, "page", "page").length };
  }
  console.log(JSON.stringify({ data, html, calls, triggerProbe, unchanged: JSON.stringify(before) === JSON.stringify(hash()) }));
} catch (e) { console.log(JSON.stringify({ error: (e as Error).message, calls, unchanged: JSON.stringify(before) === JSON.stringify(hash()) })); }
finally { rmSync(root, { recursive: true, force: true }); }

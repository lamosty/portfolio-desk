import { mock } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
process.env.DESK_DATA_DIR = root; process.env.OML_DIR = join(root, "legacy");
let now = Date.parse("2031-04-20T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
let broker = 0, network = 0;
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { broker++; throw new Error("Synthetic broker forbidden"); } }));
globalThis.fetch = (async () => { network++; throw new Error("Synthetic network forbidden"); }) as unknown as typeof fetch;
const { config } = await import("../../src/config");
config();
const { readNotes } = await import("../../src/store");
const { readLadder } = await import("../../src/ladder");
const { logIdea, writeNoteTool, whatsNew } = await import("../../src/tools");
const parts = (pct: number) => [{ label: "Synthetic growth input", pct: pct + 5, basis: "model" as const }, { label: "Downside case", pct: -5, basis: "scenario" as const }];
const view = { symbol: "SYNTA", expectedReturnPct: 12, returnParts: parts(12), horizon: "2032-04-19", lossAtExitPct: 20, lossKind: "scenario" as const, lossPrice: 80, evidenceDate: "2031-04-19" };
const check = writeNoteTool({ title: "Synthetic checked holding", body: "Synthetic only.", symbols: ["SYNTA"], source: "background", job: "results-check", model: "Codex / synthetic-model", ladderView: view });
writeNoteTool({ title: "Bull-only view", body: "Synthetic bullish case only.", ladderView: { ...view, symbol: "SYNTB", returnParts: [{ label: "Bull only", pct: 12, basis: "scenario" }] } });
const review = writeNoteTool({ title: "Synthetic independent review", body: "Verdict: agree\nThe synthetic figures are sound.", symbols: ["SYNTA"], source: "background", job: "results-review", model: "Codex / synthetic-model" });
writeNoteTool({ title: "Synthetic hurdle", body: "Synthetic hurdle evidence.", symbols: ["SYNTH"], ladderView: { ...view, symbol: "SYNTH", expectedReturnPct: 7, returnParts: parts(7), lossKind: "exit" } });
let invalidRejected = false;
try { writeNoteTool({ title: "Invalid synthetic input", body: "Must not save.", ladderView: { ...view, lossAtExitPct: -1 } }); } catch { invalidRejected = true; }
let sumRejected = false, missingRejected = 0;
try { writeNoteTool({ title: "Invalid synthetic sum", body: "Must not save.", ladderView: { ...view, returnParts: parts(11.49) } }); } catch { sumRejected = true; }
for (const patch of [{ returnParts: undefined }, { lossKind: undefined }]) {
  try { writeNoteTool({ title: "Invalid synthetic missing field", body: "Must not save.", ladderView: { ...view, ...patch } }); } catch { missingRejected++; }
}
// Like-for-like rules: no basis, sales growth alone, a multiple part above 10 points, reported mixed with adjusted.
let rulesRejected = 0;
for (const returnParts of [[{ label: "Synthetic growth input", pct: 12 }], [{ label: "Sales growth", pct: 12, basis: "sales" }],
  [{ label: "Multiple gap to peers", pct: 12, basis: "adjusted" }], [{ label: "Earnings growth", pct: 8, basis: "adjusted" }, { label: "Multiple on reported earnings", pct: 4, basis: "reported" }]]) {
  try { writeNoteTool({ title: "Invalid synthetic rule", body: "Must not save.", ladderView: { ...view, returnParts } as typeof view }); } catch { rulesRejected++; }
}
const legacy = { symbol: "CASH", expectedReturnPct: 1, horizon: view.horizon, evidenceDate: view.evidenceDate, lossAtExitPct: 1 };
writeFileSync(join(root, "notes", "legacy.md"), `---\ntitle: "Synthetic legacy"\ncreatedAt: 2031-04-19T10:00:00Z\nsource: background\nsymbols: ["CASH"]\nsources: []\nladderView: ${JSON.stringify(legacy)}\n---\nSynthetic legacy evidence.\n`);
const log = logIdea({ symbol: "SYNTA", action: "buy", source: "background", model: "Codex / synthetic-model", thesis: "Synthetic only.", check: check.saved, review: review.saved, verdict: "agree", price: 100 });
const beforeReader = broker;
const ladder = readLadder();
const readerBrokerCalls = broker - beforeReader;
const front = readFileSync(join(root, "notes", check.saved), "utf8");
writeFileSync(join(root, "baseline.json"), JSON.stringify({ runId: "11111111-1111-4111-8111-111111111111" }));
const draft = { title: "Synthetic metadata", body: "Unchanged synthetic body.", symbols: ["SYNTM"], source: "background", job: "results-check", model: "Codex / synthetic-model" };
const first = writeNoteTool({ ...draft, ladderView: { ...view, symbol: "SYNTM", expectedReturnPct: 2, returnParts: parts(2) } });
const updated = writeNoteTool({ ...draft, ladderView: { ...view, symbol: "SYNTM", expectedReturnPct: 4, returnParts: parts(4), lossKind: "exit", lossPrice: 75 } });
const updatedNote = readNotes().find(n => n.file === updated.saved);
const compact = await whatsNew({ peek: true, since: "2031-01-01T00:00:00Z" });
now = Date.parse("2031-04-20T15:01:00Z");
const retryDraft = { title: "Synthetic sources-only retry", body: "Unchanged research for two synthetic instruments.", symbols: ["SYNTA", "SYNTB"], source: "background", job: "results-check" };
const initial = writeNoteTool({ ...retryDraft, ladderView: [view, { ...view, symbol: "SYNTB" }] });
now = Date.parse("2031-04-20T15:02:00Z");
writeNoteTool({ title: "Synthetic withdrawn estimate", body: "The synthetic estimate is no longer supported.", ladderView: { symbol: "SYNTA", status: "withdrawn", reason: "Synthetic forecast withdrawn" } });
now = Date.parse("2031-04-20T15:03:00Z");
const retry = writeNoteTool({ ...retryDraft, sources: ["https://sources.example/retry"] });
const retryNote = readNotes().find(n => n.file === initial.saved);
const afterRetry = readLadder();
now = Date.parse("2031-04-20T15:04:00Z");
writeNoteTool({ ...retryDraft, ladderView: { ...view, symbol: "SYNTB", expectedReturnPct: 7, returnParts: parts(7) } });
now = Date.parse("2031-04-20T15:05:00Z");
writeNoteTool({ ...retryDraft, sources: ["https://sources.example/second-retry"] });
const explicitNote = readNotes().find(n => n.file === initial.saved);
const afterExplicit = readLadder();
now = Date.parse("2031-04-20T15:06:00Z");
const withdrawn = { symbol: "SYNTA", status: "withdrawn" as const, reason: "Same-note forecast withdrawn" };
writeNoteTool({ ...retryDraft, ladderView: [withdrawn, { ...view, symbol: "SYNTB", expectedReturnPct: 8, returnParts: parts(8) }] });
now = Date.parse("2031-04-20T15:07:00Z");
const partial = writeNoteTool({ ...retryDraft, ladderView: { ...view, symbol: "SYNTB", expectedReturnPct: 9, returnParts: parts(9) } });
now = Date.parse("2031-04-20T15:08:00Z");
writeNoteTool({ ...retryDraft, sources: ["https://sources.example/partial-retry"] });
const partialNote = readNotes().find(n => n.file === initial.saved);
const afterPartial = readLadder();
now = Date.parse("2031-04-20T15:09:00Z");
writeNoteTool({ ...retryDraft, ladderView: view });
const revivedNote = readNotes().find(n => n.file === initial.saved);
const afterRevived = readLadder();
now = Date.parse("2031-04-20T15:10:00Z");
writeNoteTool({ ...retryDraft, ladderView: Array.from({ length: 12 }, (_, i) => ({ ...view, symbol: `SYNT${i}` })) });
const accumulatedNote = readNotes().find(n => n.file === initial.saved);
const afterAccumulated = readLadder();
console.log(JSON.stringify({ invalidRejected, sumRejected, missingRejected, rulesRejected, invalidSaved: readNotes().filter(n => n.title.startsWith("Invalid synthetic")).length,
  legacy: readNotes().find(n => n.file === "legacy.md")?.ladderView, stored: front.includes('ladderView: {'), roundTrip: readNotes().find(n => n.file === check.saved)?.ladderView,
  metadata: { sameFile: first.saved === updated.saved, updated: updated.metadataUpdated, view: updatedNote?.ladderView },
  readerBrokerCalls, network, ladder, log, summary: compact.ladder, summarySize: JSON.stringify(compact.ladder).length,
  retry: { sameFile: initial.saved === retry.saved, at: retryNote?.metadataUpdatedAt, dates: retryNote?.ladderUpdatedAt,
    line: afterRetry.lines.find(l => l.symbol === "SYNTA"), explicitDates: explicitNote?.ladderUpdatedAt,
    afterExplicit: afterExplicit.lines.filter(l => ["SYNTA", "SYNTB"].includes(l.symbol)) },
  partial: { sameFile: initial.saved === partial.saved, views: partialNote?.ladderView, dates: partialNote?.ladderUpdatedAt,
    lines: afterPartial.lines.filter(l => ["SYNTA", "SYNTB"].includes(l.symbol)),
    revivedViews: revivedNote?.ladderView, revivedDates: revivedNote?.ladderUpdatedAt,
    revivedLines: afterRevived.lines.filter(l => ["SYNTA", "SYNTB"].includes(l.symbol)),
    accumulatedCount: Array.isArray(accumulatedNote?.ladderView) ? accumulatedNote.ladderView.length : 0,
    accumulatedLines: afterAccumulated.lines.filter(l => ["SYNTA", "SYNTB"].includes(l.symbol)) },
  compactSize: JSON.stringify(compact).length, target: compact.projection.targetBytes }));

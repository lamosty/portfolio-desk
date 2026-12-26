import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bookLevelKey, type SourcedLevel } from "../src/agreement-types";
import { evaluateBookLevels, newLevelState, readLevelState, runLevelPoll, saveLevelJson } from "../src/level-watch";
import { useTimeZone } from "./fixtures/time-zone";

useTimeZone("Europe/Berlin");
const at = (text: string) => Date.parse(text);
const first = at("2026-10-20T15:00:00Z"), closeAt = at("2026-10-20T20:00:00Z"), next = at("2026-10-21T15:00:00Z");
const line: SourcedLevel = { symbol: "FICX", op: "below", level: 100, basis: "close", note: "Agreed fictional closing line", sources: ["fictional.md"] };
const edited: SourcedLevel = { ...line, note: "Agreed fictional closing line, clarified wording" };
const close = (price = 99) => ({ price, at: closeAt, day: "2026-10-20" });
function pending() {
  const state = newLevelState();
  const warning = evaluateBookLevels([line], { FICX: { price: 99, at: first } }, state, first);
  expect(warning.map(n => n.kind)).toEqual(["warning"]);
  warning[0]!.channels = { lead: "accepted", telegram: "accepted" };
  evaluateBookLevels([line], { FICX: { price: 99, at: -1 } }, state, closeAt + 300000);
  expect(state.levels[bookLevelKey(line)]!.closeChecks).toHaveProperty("2026-10-20");
  return state;
}

for (const [price, verdict] of [[99, "confirmed"], [101, "held"]] as const)
  test(`a wording-only edit preserves yesterday's outstanding ${verdict} verdict`, () => {
    const state = pending(), unchanged = structuredClone(state), quote = { price: 101, at: next, closes: [close(price)] };
    expect(evaluateBookLevels([line], { FICX: quote }, unchanged, next).map(n => [n.kind, n.day])).toEqual([[verdict, "2026-10-20"]]);
    expect(evaluateBookLevels([edited], { FICX: quote }, state, next).map(n => [n.kind, n.day])).toEqual([[verdict, "2026-10-20"]]);
    expect(evaluateBookLevels([edited], { FICX: quote }, state, next)).toEqual([]);
  });

test("the first poll after a wording edit requests the missing historical close and delivers it once", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-wording-close-"));
  saveLevelJson(root, "level-watch-state.json", pending());
  const requested: string[] = [], delivered: string[] = [];
  const poll = () => runLevelPoll({ root, bookRoot: join(root, "book"), now: next, clock: () => next,
    signal: new AbortController().signal, loadLevels: () => ({ ok: true, levels: [edited] }), loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(), marketDataPrices: async () => ({}), budget: () => ({ usedLast24h: 0, budget: 9000 }),
    quote: async (_symbol, _now, _signal, _clock, day) => {
      if (day) { requested.push(day); return { price: 101, at: next, close: close() }; }
      return { price: 101, at: next };
    },
    send: async (channel, notice) => { if (channel === "lead") delivered.push(`${notice.kind} ${notice.day}`); return "accepted"; },
  });
  await poll(); await poll();
  expect(requested).toEqual(["2026-10-20"]);
  expect(delivered).toEqual(["confirmed 2026-10-20"]);
  expect(readLevelState(root).levels[bookLevelKey(line)]!.closes).toContain("2026-10-20");
});

test("old warnings without explicit close checks keep their obligation through a wording edit", () => {
  const state = pending(); delete state.levels[bookLevelKey(line)]!.closeChecks;
  expect(evaluateBookLevels([edited], { FICX: { price: 101, at: next, closes: [close()] } }, state, next).map(n => n.kind)).toEqual(["confirmed"]);
});

test("a wording edit carries the closing day's previous price for percentage lines", () => {
  const original: SourcedLevel = { ...line, op: "dropPct", level: 5 }, state = newLevelState();
  const notices = evaluateBookLevels([original], { FICX: { price: 94, previous: 100, at: first } }, state, first);
  notices[0]!.channels = { lead: "accepted", telegram: "accepted" };
  expect(evaluateBookLevels([{ ...original, note: edited.note }], { FICX: { price: 120, previous: 130, at: next, closes: [close(94)] } }, state, next)
    .filter(n => n.day === "2026-10-20").map(n => n.kind)).toEqual(["confirmed"]);
});

test("price, direction, symbol and phone changes retain the existing cancellation behavior", () => {
  for (const change of [{ level: 98 }, { op: "above" as const }, { symbol: "FICY" }, { phone: false as const }]) {
    const state = pending(), changed: SourcedLevel = { ...edited, ...change };
    const notices = evaluateBookLevels([changed], { [changed.symbol]: { price: 101, at: next, closes: [close()] } }, state, next);
    expect(notices.filter(n => n.day === "2026-10-20")).toEqual([]);
  }
  const state = pending();
  evaluateBookLevels([], {}, state, next);
  expect(evaluateBookLevels([edited], { FICX: { price: 101, at: next, closes: [close()] } }, state, next)).toEqual([]);
});

import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BookLevel, BookPlanStep } from "../src/agreement-types";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import { matchingWaitingSteps } from "../src/plan-step-trigger";
import { readLevelState, runLevelPoll, saveLevelJson } from "../src/level-watch";
import { readBreadthState, runBreadthPoll } from "../src/breadth-watch";
import { saveWashoutSnapshot } from "../src/data/washout-snapshot";
import type { Bar } from "../src/data/bars";

const signal = new AbortController().signal;
const step = (id: string, extra: Partial<BookPlanStep> = {}): BookPlanStep => ({ id, title: `Synthetic ${id}`, symbol: "FVEX", sizePctNav: 1.5,
  date: "2026-10-30", state: "waiting", condition: "After the trigger", ...extra });
const steps = [step("linked", { ideaId: "idea-a" }), step("symbol-only"), step("washout", { condition: "After a washout" }),
  step("results", { condition: "After company results" }), step("earnings", { title: "Review earnings" }), step("done", { state: "done" }), step("next", { state: "next" })];
test("waiting triggers prefer idea identity, fall back to symbol and exclude results and inactive steps", () => {
  expect(matchingWaitingSteps(steps, { kind: "level", ideaId: "idea-a", symbol: "OTHER" }).map(s => s.id)).toEqual(["linked"]);
  expect(matchingWaitingSteps(steps, { kind: "level", ideaId: "unknown", symbol: "FVEX" }).map(s => s.id)).toEqual(["linked", "symbol-only", "washout"]);
  expect(matchingWaitingSteps(steps, { kind: "level", symbol: "OTHER" })).toEqual([]);
  expect(matchingWaitingSteps(steps, { kind: "washout" }).map(s => s.id)).toEqual(["washout"]);
});

async function fixture(fn: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "desk-step-trigger-"));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function seedAgreements(root: string, plan: BookPlanStep[], levels: BookLevel[] = []) {
  initAgreements(root, {
    ...emptyAgreementsStore("2026-10-28T10:00:00Z"),
    plan: plan.map(p => ({ ...p, tag: "desk" as const })),
    levels: levels.map((l, i) => ({ id: `lvl-${i}`, tag: "owner" as const, kind: "alert" as const, ...l })),
  }, { actor: "test", source: "synthetic", ownerWords: "Synthetic levels", now: "2026-10-28T10:00:00Z" });
}
test("level checks extend only the one existing lead notice, save its intent and never repeat uncertain sends", async () => {
  for (const uncertain of [false, true]) await fixture(async (root) => {
    seedAgreements(root, [step("level-step"), step("results", { condition: "After results" })], [{ symbol: "FVEX", op: "below", level: 100, basis: "touch", note: "Synthetic level" }]);
    const now = Date.parse("2026-10-28T15:00:00Z"), sent: { channel: string; text: string }[] = [];
    const poll = () => runLevelPoll({ root, now, signal, quote: async () => ({ price: 99, at: now }),
      send: async (channel, notice) => {
        const saved = JSON.parse(readFileSync(join(root, "level-watch-state.json"), "utf8")).notices[0];
        expect(saved.channels[channel]).toBe("sending");
        if (channel === "lead") expect(saved.leadText).toBe(notice.text);
        sent.push({ channel, text: notice.text });
        if (uncertain && channel === "lead") throw new Error("Synthetic uncertain send");
        return "accepted";
      } });
    await poll(); await poll();
    expect(sent.map(s => s.channel).sort()).toEqual(["lead", "telegram"]);
    const lead = sent.find(s => s.channel === "lead")!.text, owner = sent.find(s => s.channel === "telegram")!.text;
    expect(lead).toStartWith("Waiting Book steps:");
    expect(lead).toContain("Synthetic level-step (FVEX; 1.5% of the portfolio)");
    expect(lead).toContain("level alarm at 2026-10-28T15:00:00.000Z");
    expect(lead).toContain("at 99");
    expect(lead).toContain("Start a check pair before answering the owner.");
    expect(lead).not.toContain("Synthetic results");
    // Since the shorter phone alarms the phone gets only the crossing; the lead keeps the full terms.
    expect(lead).toEndWith("Synthetic level: FVEX at 99, below the 100 line (16:00 Berlin). Nothing was traded; the desk has seen it too.");
    expect(owner).toBe("FVEX at 99, below the 100 line (16:00 Berlin). Information only; nothing was traded.");
    expect(owner).not.toContain("check pair");
    const state = readLevelState(root); state.notices[0]!.channels.lead = "sending";
    saveLevelJson(root, "level-watch-state.json", state);
    await poll(); expect(sent).toHaveLength(2);
    expect(readLevelState(root).notices[0]!.channels.lead).toBe("uncertain");
  });
});

function source(date: string, above: number) {
  const dates = Array.from({ length: 50 }, (_, i) => new Date(Date.parse(date) - (49 - i) * 864e5).toISOString().slice(0, 10));
  const members = Array.from({ length: 100 }, (_, i) => `S${i}`);
  return () => ({ dates, members, readHistories: () => new Map(members.map((s, i) => [s,
    dates.map((date, j): Bar => ({ date, close: j === 49 ? i < above ? 101 : 99 : 100 }))])) });
}
test("washout checks use dated cached closes, keep owner text and consume each durable event once", async () => {
  for (const uncertain of [false, true]) await fixture(async (root) => {
    seedAgreements(root, [step("washout", { condition: "After a washout" }), step("missing", { symbol: "STNX", title: "Washout add" }), step("results", { condition: "After results" })]);
    saveWashoutSnapshot({ evaluatedAt: "2026-10-28T21:00:00.000Z", asOf: "2026-10-28",
      scope: { universe: "explicit", symbols: ["FVEX"], minMarketCap: 0, minBelowHighPct: 15, nearSma200Pct: 4 },
      coverage: { requestedUniqueMembers: 1, priceCovered: 1, accountingCached: 1, eligibilityUnknown: 0 },
      rows: [{ symbol: "FVEX", company: "Synthetic Firvale", close: 80, distanceHighPct: -20, revenueGrowthPct: 10 }] }, root);
    const sent: { channel: string; text: string }[] = [];
    const poll = (date = "2026-10-28", reading = 29, dryRun = false) => runBreadthPoll({ root, now: Date.parse("2026-10-30T21:00:00Z"), signal, source: source(date, reading), dryRun,
      send: async (channel, notice) => {
        const attempts = JSON.parse(readFileSync(join(root, "breadth-watch-state.json"), "utf8")).episodes.at(-1).attempts;
        expect(attempts.find((a: any) => a.channel === channel && a.text === notice.text)?.outcome).toBe("sending");
        sent.push({ channel, text: notice.text });
        if (uncertain && channel === "lead" && notice.text.startsWith("Washout trigger:")) throw new Error("Synthetic uncertain send");
        return "accepted";
      } });
    await poll("2026-10-28", 29, true); expect(sent).toEqual([]);
    await poll(); await poll();
    expect(sent).toHaveLength(3); // Existing early note, unchanged owner alert, one check request.
    const check = sent.find(s => s.text.startsWith("Washout trigger:"))!;
    expect(check.channel).toBe("lead");
    expect(check.text).toContain("29% at the 2026-10-28 close, observed 2026-10-30T21:00:00.000Z");
    expect(check.text).toContain("Synthetic washout (FVEX; 1.5% of the portfolio). Cached close: 80 on 2026-10-28.");
    expect(check.text).toContain("Cached close: unavailable.");
    expect(check.text).not.toContain("Synthetic results");
    expect(sent.find(s => s.channel === "telegram")!.text).toBe("29% of US stocks were above their 50-day average at the October 28 close: check the washout plan. Coverage: 100 of 100 tracked stocks; minimum 95%.");
    const state = readBreadthState(root), attempt = state.episodes[0]!.attempts.find(a => a.kind === "alert" && a.channel === "lead")!;
    attempt.outcome = "sending"; saveLevelJson(root, "breadth-watch-state.json", state);
    await poll(); expect(sent).toHaveLength(3);
    expect(readBreadthState(root).episodes[0]!.attempts.find(a => a.kind === "alert" && a.channel === "lead")!.outcome).toBe("uncertain");
    await poll("2026-10-29", 37); await poll("2026-10-30", 29);
    expect(sent.filter(s => s.text.startsWith("Washout trigger:"))).toHaveLength(2);
  });
});

test("an invalid waiting plan blocks washout delivery until agreements are repaired", () => fixture(async (root) => {
  seedAgreements(root, [step("washout", { condition: "After a washout" })]);
  const file = join(root, "agreements.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"state":"waiting"', '"state":"invalid"'));
  const sent: string[] = [];
  const result = await runBreadthPoll({ root, now: Date.parse("2026-10-30T08:00:00Z"), signal, source: source("2026-10-28", 29),
    send: async (channel) => { sent.push(channel); return "accepted"; } });
  expect(sent).toEqual([]);
  expect(result.status).toBe("not known");
  expect(result.error).toContain("Agreements unavailable");
}));

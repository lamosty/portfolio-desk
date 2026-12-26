import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoveryAnswerSchema, discoveryNote, discoveryPrompt, opposingAnswerSchema, opposingNote,
  opposingPrompt, standingViewSummary, validateDiscoveryAnswer, validateOpposingAnswer,
} from "../src/data/grok-x-special";
import { schemaMismatch } from "../src/data/grok-x";
import type { GrokAccountRecord } from "../src/data/grok-x-accounts";

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "desk-grok-special-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse("2026-12-16T07:00:00Z");

describe("standing view summary", () => {
  test("reads desk-view.json in one or two sentences and falls back cleanly when missing", () => {
    const root = temp();
    expect(standingViewSummary(root)).toContain("Standing view unavailable");
    writeFileSync(join(root, "desk-view.json"), JSON.stringify({
      version: 1,
      updatedAt: "2026-12-15T18:00:00.000Z",
      view: {
        asOf: "2026-12-15",
        risk: "Hold risk steady with a constructive tilt toward chip infrastructure.",
        fact: "Credit spreads remain tight and hyperscaler spend guides higher.",
        nextEuro: "Stage into quality on pullbacks.",
      },
      holdings: [],
      signs: [],
      outside: [],
    }), { mode: 0o600 });
    expect(standingViewSummary(root)).toBe(
      "Standing view (as of 2026-12-15): Hold risk steady with a constructive tilt toward chip infrastructure. Credit spreads remain tight and hyperscaler spend guides higher.",
    );
  });
});

describe("discovery validation and note", () => {
  const cand = (handle: string, side: "against" | "with" | "mixed", links?: string[]) => ({
    handle,
    side,
    why: `Posts dated calls on macro and chips (${side}).`,
    sample: links ?? [`https://x.com/${handle}/status/1`, `https://x.com/${handle}/status/2`, `https://x.com/${handle}/status/3`],
  });

  test("validates handle form, 3 distinct own-handle sample links, exclusions, addedBy and >=2 against quota", () => {
    const excluded = new Set(["already_followed", "recently_dropped", "muted_handle"]);
    const surfaced = new Set(["surf_bear"]);

    // Case 1: 0 active, only 1 valid against + 4 with -> accepts 1 against + 3 with (leaves 1 against slot open!).
    const answer1 = {
      accounts: [
        cand("bad handle!", "against"),
        cand("already_followed", "against"),
        cand("muted_handle", "against"),
        cand("foreign_links", "against", ["https://x.com/someone_else/status/9", "https://x.com/i/status/10", "https://x.com/foreign_links/status/11"]),
        cand("two_links_only", "against", ["https://x.com/two_links_only/status/1", "https://twitter.com/TWO_LINKS_ONLY/status/1?s=1", "https://x.com/two_links_only/status/2"]),
        cand("surf_bear", "against", ["https://twitter.com/surf_bear/status/11?s=20", "https://x.com/other/status/12", "https://x.com/surf_bear/status/13", "https://x.com/surf_bear/status/14"]),
        cand("bull_1", "with"),
        cand("bull_2", "with"),
        cand("bull_3", "mixed"),
        cand("bull_4", "with"),
      ],
    };
    expect(schemaMismatch(answer1, discoveryAnswerSchema())).toBeUndefined();
    const res1 = validateDiscoveryAnswer(answer1, { activeTrials: [], excluded, surfacedHandles: surfaced });
    expect(res1.accepted.map(a => [a.handle, a.side, a.addedBy])).toEqual([
      ["surf_bear", "against", "surfaced"],
      ["bull_1", "with", "discovery"],
      ["bull_2", "with", "discovery"],
      ["bull_3", "mixed", "discovery"],
    ]);
    // Foreign link stripped from surf_bear's samples; all 3 remaining own-handle links kept.
    expect(res1.accepted[0]!.sample).toEqual([
      "https://x.com/surf_bear/status/11",
      "https://x.com/surf_bear/status/13",
      "https://x.com/surf_bear/status/14",
    ]);
    expect(res1.rejected).toBe(5);
    expect(res1.droppedSampleLinks).toBe(3);
    expect(res1.againstShortfall).toBe(1);
    expect(res1.againstFound).toBe(1);
    expect(res1.againstNeeded).toBe(2);

    // Note title uses desk time zone (23:30 UTC Dec 15 is Dec 16 in Europe/Berlin).
    const note = discoveryNote({
      standingView: "Standing view (as of 2026-12-15): Hold risk.",
      validated: res1,
      reviewDecisions: [],
      muted: [],
      activeAfter: 4,
      now: Date.parse("2026-12-15T23:30:00Z"),
      timeZone: "Europe/Berlin",
    });
    expect(note.title).toBe("X accounts on trial, 2026-12-16");
    expect(note.headline).toBe("X accounts on trial");
    expect(note.body).toContain("@surf_bear (against, surfaced)");
    expect(note.body).toContain("1 against slot left open");
    expect(note.body).toContain("Active trials after run: 4/5.");

    // Case 2: 3 active non-against trials -> 0 non-against allowed, only against fills remaining slots.
    const active: GrokAccountRecord[] = [1, 2, 3].map(i => ({
      handle: `old_${i}`, side: "with", why: "w", sample: [], addedBy: "discovery",
      startedAt: "2026-12-01T00:00:00Z", reviewAt: "2026-12-29T00:00:00Z", status: "trial",
    }));
    const res2 = validateDiscoveryAnswer({ accounts: [cand("bear_1", "against"), cand("bull_5", "with")] }, {
      activeTrials: active, excluded: new Set(), surfacedHandles: new Set(),
    });
    expect(res2.accepted.map(a => a.handle)).toEqual(["bear_1"]);
    expect(res2.againstShortfall).toBe(1);
  });

  test("discovery prompt includes standing view, candidates, exclusions and against count", () => {
    const p = discoveryPrompt({
      now: NOW,
      standingView: "Standing view (as of 2026-12-15): Hold risk.",
      freeSlots: 3,
      needAgainst: 2,
      candidates: [{ handle: "wire_one", factCount: 3, totalCount: 4, sample: ["https://x.com/wire_one/status/1"], latestAt: "2026-12-15T00:00:00Z" }],
      excluded: ["alpha_desk", "beta_wire"],
    });
    expect(p).toContain("Standing view (as of 2026-12-15): Hold risk.");
    expect(p).toContain("At least 2 of them must lean \"against\"");
    expect(p).toContain("@wire_one (3 fact posts in 28d)");
    expect(p).toContain("@alpha_desk, @beta_wire");
  });
});

describe("opposing case validation and note", () => {
  test("requires own-handle status links, parses YYYY-MM-DD early confirmations, uses desk time zone, and skips note with zero valid facts", () => {
    const answer = {
      case: "Memory inventory is building ahead of hyperscaler digestions.",
      direction: "bear",
      facts: [
        { fact: "Channel checks show 6-week inventory rise.", handle: "alpha_desk", link: "https://x.com/alpha_desk/status/5001", postedAt: "2026-12-14T12:00:00Z" },
        { fact: "Generic /i/status link dropped.", handle: "alpha_desk", link: "https://x.com/i/status/5003", postedAt: "2026-12-14T12:00:00Z" },
        { fact: "Foreign handle link dropped.", handle: "beta_wire", link: "https://x.com/other_wire/status/5004", postedAt: "2026-12-14T12:00:00Z" },
        { fact: "Bad link dropped.", handle: "beta_wire", link: "https://example.org/post", postedAt: "2026-12-14T12:00:00Z" },
        { fact: "Too old dropped.", handle: "gamma_news", link: "https://x.com/gamma_news/status/5002", postedAt: "2026-12-01T12:00:00Z" },
      ],
      earlyConfirmations: [
        { signal: "Memory contract prices drop in January survey", date: "2027-01-10" },
        { signal: "Impossible calendar date dropped", date: "2027-02-30" },
        { signal: "Unparseable date dropped", date: "early Q1" },
      ],
    };
    expect(schemaMismatch(answer, opposingAnswerSchema())).toBeUndefined();
    const opp = validateOpposingAnswer(answer, NOW);
    expect(opp.direction).toBe("bear");
    expect(opp.facts).toHaveLength(1);
    expect(opp.droppedFacts).toBe(4);
    expect(opp.earlyConfirmations).toEqual([{ signal: "Memory contract prices drop in January survey", date: "2027-01-10" }]);

    const prompt = opposingPrompt({ now: NOW, standingView: "Standing view: constructive.", handles: ["alpha_desk", "trial_bear"] });
    expect(prompt).toContain("@alpha_desk, @trial_bear");
    expect(prompt).toContain("Look back 7 days");

    const note = opposingNote({
      standingView: "Standing view: constructive.",
      opposing: opp,
      candidates: [{ handle: "fresh_wire", factCount: 4, totalCount: 5, sample: ["https://x.com/fresh_wire/status/1"], latestAt: "2026-12-15T00:00:00Z" }],
      now: Date.parse("2026-12-15T23:30:00Z"),
      timeZone: "Europe/Berlin",
    })!;
    expect(note.title).toBe("Case against the desk's view, 2026-12-16");
    expect(note.headline).toBe("Case against the desk's view");
    expect(note.body).toContain("Unverified posts from X, gathered by Grok; for Sunday's weekly page only.");
    expect(note.body).toContain("Strongest case against (bear):");
    expect(note.body).toContain("2027-01-10: Memory contract prices drop in January survey");
    expect(note.body).toEndWith("Top surfaced candidates (last 28 days): @fresh_wire (4 facts).");
    expect(note.sources).toEqual(["https://x.com/alpha_desk/status/5001"]);

    // Unparseable early-confirmation date falls back to the "no dated confirmation given" line.
    const undated = validateOpposingAnswer({
      ...answer,
      earlyConfirmations: [{ signal: "Distributor checks weaken", date: "next month" }],
    }, NOW);
    expect(undated.earlyConfirmations).toEqual([]);
    const undatedNote = opposingNote({
      standingView: "Standing view: constructive.",
      opposing: undated,
      candidates: [],
      now: NOW,
      timeZone: "Europe/Berlin",
    })!;
    expect(undatedNote.body).toContain("What would confirm it early: no dated confirmation given.");

    // Zero valid facts produces no note.
    const noFacts = validateOpposingAnswer({
      ...answer,
      facts: [{ fact: "Only /i/status link", handle: "alpha_desk", link: "https://x.com/i/status/5003", postedAt: "2026-12-14T12:00:00Z" }],
    }, NOW);
    expect(noFacts.facts).toEqual([]);
    expect(opposingNote({ standingView: "Standing view: constructive.", opposing: noFacts, candidates: [], now: NOW, timeZone: "Europe/Berlin" })).toBeUndefined();
  });
});

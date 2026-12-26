// All instruments and amounts in this file are synthetic.
import { describe, expect, test } from "bun:test";
import { summarize, type Graded } from "../src/grade";
import { actedOn, optionDirection, weekMirror, type Trade } from "../src/mirror";
import type { Idea } from "../src/store";
import { clipNote } from "../src/tools";

const idea = (over: Partial<Idea>): Idea => ({ id: "x", createdAt: "2026-09-21T10:00:00Z", source: "interactive", symbol: "TESTCO", action: "buy", direction: "long", horizonDays: 30, thesis: "test idea", ...over });
const t = (date: string, underlying: string, side: Trade["side"], realizedBase = 0, assetClass = "STK"): Trade => ({ date, underlying, side, assetClass, realizedBase });

describe("owner trading mirror", () => {
  test("date-only trades are candidates, wrong-direction trades don't count, open windows stay unknown", () => {
    const trades = [t("2026-09-22", "TESTCO", "BUY"), t("2026-09-23", "AAA", "SELL"), t("2026-09-19", "CCC", "BUY")];
    expect(actedOn(idea({}), trades, "2026-09-30")).toBe("candidate_match");
    expect(actedOn(idea({ symbol: "AAA" }), trades, "2026-09-30")).toBe("no");
    expect(actedOn(idea({ symbol: "BBB" }), trades, "2026-09-24")).toBeUndefined();
    expect(actedOn(idea({ symbol: "AAA", direction: "short" }), trades, "2026-09-24")).toBe("candidate_match");
    expect(actedOn(idea({ symbol: "CCC" }), trades, "2026-09-30")).toBe("candidate_match");
  });

  test("options count by the exposure they add: a bought put is not acting on a bullish idea", () => {
    const put = (side: Trade["side"]): Trade => ({ ...t("2026-09-22", "TESTCO", side, 0, "OPT"), optionDirection: optionDirection("TESTCO  261016P00010000", side) });
    expect(optionDirection("TESTCO  261016P00010000", "BUY")).toBe("short");
    expect(optionDirection("TESTCO  261016C00012000", "BUY")).toBe("long");
    expect(actedOn(idea({}), [put("BUY")], "2026-09-30")).toBe("no");
    expect(actedOn(idea({}), [put("SELL")], "2026-09-30")).toBe("candidate_match");
    // A covered call is acted on by selling the call against the shares.
    const call: Trade = { ...t("2026-09-22", "TESTCO", "SELL", 0, "OPT"), optionDirection: optionDirection("TESTCO  261016C00012000", "SELL") };
    expect(actedOn(idea({ action: "covered_call" }), [call], "2026-09-30")).toBe("candidate_match");
    expect(actedOn(idea({}), [call], "2026-09-30")).toBe("no");
  });

  test("week summary: quick share round trips (not option spreads) and realized result", () => {
    const trades = [t("2026-09-21", "DDD", "BUY"), t("2026-09-22", "DDD", "SELL", -30), t("2026-09-22", "EEE", "BUY"), t("2026-09-10", "FFF", "BUY"), t("2026-09-23", "GGG", "BUY", 0, "OPT"), t("2026-09-23", "GGG", "SELL", 0, "OPT")];
    const ideas = [idea({ origin: "x:@someone" }), idea({ symbol: "EEE", origin: "desk" }), idea({ symbol: "TESTCO", origin: "owner", action: "hold" })];
    const w = weekMirror(trades, "2026-09-20", 10_000, ideas, "2026-09-30");
    expect(w.executions).toBe(5);
    expect(w.quickRoundTrips).toEqual(["DDD"]);
    expect(w.realizedPctNav).toBe(-0.3);
    expect(w.ideasChecked).toBe(1);
    expect(w.candidateMatches).toBe(0);
  });
});

describe("scoreboard summary", () => {
  const g = (origin: string, deskView: Graded["deskView"], vs: number, acted?: Graded["acted"]): Graded => ({ id: origin + vs, symbol: "X", action: "buy", source: "interactive", origin, deskView, createdAt: "2026-09-01", kind: "stock", sessions: 10, nowPct: vs, nowVsBenchPct: vs, checkpoints: { "5d": { pct: vs, vsBenchPct: vs } }, acted });
  test("groups by whose idea it was and by the desk's verdict on others' ideas", () => {
    const s = summarize([g("desk", "act", 4), g("x:@a", "skip", -6, "candidate_match"), g("x:@a", "act", 2, "no"), g("owner", "wait", -1)]);
    expect(s.byOrigin["x:@a"]!.ideas).toBe(2);
    expect(s.byOrigin["x:@a"]!.now!.avgVsBenchPct).toBe(-2);
    expect(s.deskFilter["desk said skip"]!.now!.avgPct).toBe(-6);
    expect(s.deskFilter["desk said act"]!.ideas).toBe(1); // the desk's own ideas are not in its filter record
    expect(s.ownerTraded["candidate match (timing and causality unverified)"]!.ideas).toBe(1);
    expect(s.all.d5!.n).toBe(4);
  });
  test("the desk's own ideas are split by its view so its acted calls have their own record", () => {
    const s = summarize([g("desk", "act", 4), g("desk", "skip", 9), g("desk", "wait", -2), g("x:@a", "skip", -6)]);
    expect(s.deskViews["desk said act"]!.now!.avgPct).toBe(4);
    expect(s.deskViews["desk said skip"]!.ideas).toBe(1);
    expect(s.deskViews["desk said wait"]!.ideas).toBe(1);
    expect(Object.keys(s.deskViews)).toHaveLength(3);
  });
});

describe("whats_new notes", () => {
  test("a background note comes whole; a long session note is clipped with a pointer to the rest", () => {
    const body = "x".repeat(2700);
    expect(clipNote({ title: "Pre-market 2026-09-28", source: "background", body })).toBe(body);
    const clipped = clipNote({ title: "Monday plan", source: "interactive", body });
    expect(clipped.length).toBeLessThan(1700);
    expect(clipped).toContain('read_notes with query "Monday plan"');
  });
});

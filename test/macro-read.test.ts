import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forecasterOf, parseForecastBlock, parseQuestions } from "../src/calc/forecast-grade";

const repo = join(import.meta.dir, "..");
const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "macro-read-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });
const env = { PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: dataDir, ...(process.env.DESK_HTTP_PACE_MS ? { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS } : {}) };

function run(script: string, args: string[], stdin = "") {
  const r = Bun.spawnSync([process.execPath, "run", join(repo, "scripts", script), ...args], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdin: new TextEncoder().encode(stdin) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("desk-call", () => {
  test("--list names the desk tools through the same server", () => {
    const r = run("desk-call.ts", ["--list"]);
    expect(r.code).toBe(0);
    const names = r.out.split("\n");
    for (const tool of ["market", "macro", "quotes", "write_note", "read_notes", "whats_new"]) expect(names).toContain(tool);
  }, 60_000);

  test("arguments that are not one JSON object stop before any call", () => {
    expect(run("desk-call.ts", ["market", "{nope"]).code).toBe(2);
    expect(run("desk-call.ts", ["market", "[1]"]).code).toBe(2);
    expect(run("desk-call.ts", []).code).toBe(2);
  });
});

describe("macro-hunches", () => {
  const good = {
    slot: "close", date: "2026-12-16", note: "Macro read 2026-12-16 close",
    hunches: [
      { id: "Q1", topic: "dollar", question: "Does the dollar index close above 100 on Jan 8?", odds: 40,
        rule: { kind: "on", source: "fred", series: "DTWEXBGS", op: ">", value: 100, date: "2027-01-08" } },
      { id: "Q2", topic: "bitcoin", question: "Does bitcoin trade under $38,000 before Jan 15?", odds: 30,
        rule: { kind: "any", source: "coinbase", product: "BTC-USD", field: "low", op: "<", value: 38000, from: "2026-12-17", to: "2027-01-15" } },
      { id: "Q3", topic: "fed", question: "Does the Bank of Japan raise its rate in January?", odds: 55, resolves: "2027-01-23", rule: { kind: "manual" } },
    ],
  };
  const dir = join(dataDir, "lead", "shadow", "2026-12-16-macro-close");

  test("--check validates and writes nothing", () => {
    const r = run("macro-hunches.ts", ["--check"], JSON.stringify(good));
    expect(r.code).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  test("writes a run the grader reads, under the forecaster macro-read", () => {
    const r = run("macro-hunches.ts", [], JSON.stringify(good));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const parsed = parseQuestions("2026-12-16-macro-close", readFileSync(join(dir, "questions.json"), "utf8"));
    expect(parsed.errors).toEqual([]);
    expect(parsed.questions.map(q => q.id)).toEqual(["Q1", "Q2", "Q3"]);
    expect(forecasterOf("macro-read.md")).toBe("macro-read");
    expect(forecasterOf("brief.md")).toBeNull();
    expect(parseForecastBlock(readFileSync(join(dir, "macro-read.md"), "utf8"))).toEqual({ odds: { Q1: 40, Q2: 30, Q3: 55 }, warnings: [] });
    expect(statSync(join(dir, "questions.json")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("never overwrites a saved run", () => {
    const r = run("macro-hunches.ts", [], JSON.stringify(good));
    expect(r.code).toBe(1);
    expect(r.err).toContain("already exists");
  });

  test("refuses certainty, a bad rule, a dateless manual question and too many hunches", () => {
    const bad = (change: (h: any) => void) => {
      const input = structuredClone(good);
      input.date = "2026-12-17";
      change(input);
      return run("macro-hunches.ts", ["--check"], JSON.stringify(input));
    };
    expect(bad(i => { i.hunches[0].odds = 100; }).err).toContain("odds must be a number from 1 to 99");
    expect(bad(i => { i.hunches[0].odds = 0; }).code).toBe(1);
    expect(bad(i => { i.hunches[1].rule.op = "~"; }).err).toContain("bad op");
    expect(bad(i => { delete i.hunches[2].resolves; }).err).toContain("needs resolves");
    expect(bad(i => { i.hunches.push(i.hunches[0]); }).err).toContain("one to three");
    expect(bad(i => { i.slot = "noon"; }).code).toBe(1);
    expect(existsSync(join(dataDir, "lead", "shadow", "2026-12-17-macro-close"))).toBe(false);
  });

  const withSecond = () => {
    const input: any = structuredClone(good);
    input.date = "2026-12-18";
    input.hunches = input.hunches.slice(0, 2);
    input.second = { name: "macro-read-neon", hunches: [
      { id: "Q4", topic: "yen", question: "Is the yen stronger than 150 per dollar on Jan 15?", odds: 35, mainOdds: 45,
        rule: { kind: "on", source: "fred", series: "DEXJPUS", op: "<", value: 150, date: "2027-01-15" } },
    ] };
    return input;
  };

  test("a second reader's hunches are graded under its own name, with the main read's odds on them too", () => {
    const r = run("macro-hunches.ts", [], JSON.stringify(withSecond()));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const runDir = join(dataDir, "lead", "shadow", "2026-12-18-macro-close");
    const parsed = parseQuestions("2026-12-18-macro-close", readFileSync(join(runDir, "questions.json"), "utf8"));
    expect(parsed.questions.map(q => q.id)).toEqual(["Q1", "Q2", "Q4"]);
    expect(forecasterOf("macro-read-neon.md")).toBe("macro-read-neon");
    expect(parseForecastBlock(readFileSync(join(runDir, "macro-read.md"), "utf8"))).toEqual({ odds: { Q1: 40, Q2: 30, Q4: 45 }, warnings: [] });
    expect(parseForecastBlock(readFileSync(join(runDir, "macro-read-neon.md"), "utf8"))).toEqual({ odds: { Q4: 35 }, warnings: [] });
    expect(statSync(join(runDir, "macro-read-neon.md")).mode & 0o777).toBe(0o600);
  });

  test("refuses a second reader under a taken name, without the main read's odds, or reusing an id", () => {
    const bad = (change: (i: any) => void) => {
      const input = withSecond();
      input.date = "2026-12-19";
      change(input);
      return run("macro-hunches.ts", ["--check"], JSON.stringify(input));
    };
    expect(bad(i => { i.second.name = "macro-read"; }).err).toContain("second.name");
    expect(bad(i => { i.second.name = "lead"; }).code).toBe(1);
    expect(bad(i => { i.second.name = "Neon"; }).code).toBe(1);
    expect(bad(i => { delete i.second.hunches[0].mainOdds; }).err).toContain("mainOdds");
    expect(bad(i => { i.second.hunches[0].id = "Q1"; }).code).toBe(1);
    expect(bad(i => { i.second.hunches = []; }).err).toContain("one to three");
    expect(bad(() => {}).code).toBe(0);
    expect(existsSync(join(dataDir, "lead", "shadow", "2026-12-19-macro-close"))).toBe(false);
  });
});

describe("macro-events", () => {
  const coming = {
    id: "central-bank-decision", title: "Central bank rate decision", atCet: "2030-01-02T20:00:00+01:00", status: "coming",
    outcomes: [
      { text: "Holds", odds: 70, oddsBy: "market", oddsSource: "rate futures" },
      { text: "Cuts by a quarter point", odds: 30, oddsBy: "desk" },
    ],
    holdings: ["AAA", "BBB"], shareOfPortfolio: 12.5, source: "https://example.org/calendar",
  };
  const landed = {
    id: "leaders-meeting", title: "Leaders meet on trade", atCet: "2030-01-01T09:00:00+01:00", status: "landed",
    outcomes: [{ text: "A chip truce", odds: 40, oddsBy: "desk" }, { text: "No deal", odds: 60, oddsBy: "desk" }],
    landed: { outcome: "A chip truce, per the official readout", source: "https://example.org/readout", at: "2030-01-01T14:00:00+01:00" },
    holdings: [], shareOfPortfolio: 0, source: "https://example.org/schedule",
  };
  const input = (slot: string, date: string, events: unknown[]) => ({ slot, date, note: `Macro read ${date} ${slot}`, events });
  const latest = join(dataDir, "macro-read", "events.json");

  test("--check validates and writes nothing", () => {
    const r = run("macro-events.ts", ["--check"], JSON.stringify(input("data", "2030-01-01", [coming, landed])));
    expect(r.err).toBe("");
    expect(r.out).toContain("1 landed, 1 coming");
    expect(existsSync(latest)).toBe(false);
  });

  test("refuses a list the page could not show", () => {
    const bad = (change: (e: any) => void) => {
      const e = structuredClone(coming); change(e);
      return run("macro-events.ts", ["--check"], JSON.stringify(input("data", "2030-01-01", [e])));
    };
    expect(bad(e => { e.atCet = "2030-01-02T20:00:00"; }).code).toBe(1);
    expect(bad(e => { e.outcomes[0].odds = 50; }).err).toContain("add to 80");
    expect(bad(e => { delete e.outcomes[0].oddsSource; }).err).toContain("oddsSource");
    expect(bad(e => { e.source = "http://example.org"; }).code).toBe(1);
    expect(bad(e => { e.landed = landed.landed; }).err).toContain("no landed part");
    expect(bad(e => { e.holdings = ["aaa"]; }).code).toBe(1);
    expect(run("macro-events.ts", ["--check"], JSON.stringify(input("data", "2030-01-01", [coming, coming]))).err).toContain("repeat");
    const noLanded = { ...landed, landed: undefined };
    expect(run("macro-events.ts", ["--check"], JSON.stringify(input("data", "2030-01-01", [noLanded]))).err).toContain("what landed");
  });

  test("the newest slot's list is what the site reads, and a late rerun never replaces it", async () => {
    expect(run("macro-events.ts", [], JSON.stringify(input("close", "2030-01-01", [coming]))).code).toBe(0);
    const late = run("macro-events.ts", [], JSON.stringify(input("data", "2030-01-01", [coming, landed])));
    expect(late.out).toContain("stays the newest");
    const { readMacroEvents } = await import("../src/data/macro-events");
    const saved = readMacroEvents(dataDir)!;
    expect(saved.slot).toBe("close");
    expect(saved.events.map(e => e.id)).toEqual(["central-bank-decision"]);
    expect(existsSync(join(dataDir, "macro-read", "history", "2030-01-01-data.json"))).toBe(true);
    expect(statSync(latest).mode & 0o777).toBe(0o600);
    expect(run("macro-events.ts", [], JSON.stringify(input("data", "2030-01-02", [coming, landed]))).out).toContain("Saved 1 landed, 1 coming to");
    expect(readMacroEvents(dataDir)!.events).toHaveLength(2);
    expect(run("macro-events.ts", ["--show"]).out).toContain('"leaders-meeting"');
  });

  test("a landed report with no primary text is saved as unconfirmed in a field, and older lists without it still read", async () => {
    const reported = { ...landed, landed: { ...landed.landed, outcome: "A chip truce, per state media", confirmed: false } };
    const wrong = { ...landed, landed: { ...landed.landed, confirmed: "no" } };
    expect(run("macro-events.ts", ["--check"], JSON.stringify(input("data", "2030-01-03", [wrong]))).code).toBe(1);
    expect(run("macro-events.ts", [], JSON.stringify(input("data", "2030-01-03", [coming, reported]))).code).toBe(0);
    const { readMacroEvents } = await import("../src/data/macro-events");
    expect(readMacroEvents(dataDir)!.events.find(e => e.id === "leaders-meeting")!.landed!.confirmed).toBe(false);
    expect(readMacroEvents(dataDir)!.events.find(e => e.id === "central-bank-decision")!.landed).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dataDir, "macro-read", "history", "2030-01-02-data.json"), "utf8")).events[1].landed.confirmed).toBeUndefined();
  });
});

describe("the briefs", () => {
  const macro = readFileSync(join(repo, "jobs", "macro-read.md"), "utf8");
  const morning = readFileSync(join(repo, "jobs", "morning.md"), "utf8");

  test("the macro read starts from the world and makes no calls", () => {
    expect(macro).toContain("Read every market before any holding");
    expect(macro).toContain("no `log_idea`");
    expect(macro.indexOf("## 1. The world first")).toBeLessThan(macro.indexOf("## 3. The owner's money"));
    expect(macro).toContain("bun scripts/desk-call.ts");
    expect(macro).toContain("bun scripts/macro-hunches.ts");
    expect(macro).toContain("bun scripts/macro-events.ts");
    expect(macro).toContain("never run the events\nscript");
    expect(macro).toContain('"Macro read YYYY-MM-DD close"');
    expect(macro).toContain("the `close` slot never\nsends");
  });

  test("a second reader adds a view but never writes the note", () => {
    expect(macro.indexOf("## 7. A second view")).toBeLessThan(macro.indexOf("## 8. Telling the lead"));
    expect(macro).toContain("For the second reader");
    expect(macro).toContain("Where the second view differs");
    expect(macro).toContain("through `second` in the hunches input");
    expect(macro).toContain("Save no note, run the hunches script only with `--check`");
  });

  test("both slots list the coming world events and check what landed at the primary source", () => {
    const events = macro.indexOf("## 4. Events");
    expect(events).toBeGreaterThan(macro.indexOf("## 3. The owner's money"));
    expect(events).toBeLessThan(macro.indexOf("## 5. Hunches"));
    expect(macro).toContain("the 3 to 6 world events in the next 7 days");
    expect(macro).toContain("read the primary source");
    expect(macro).toContain("Every landed event sets `confirmed`");
    expect(macro).toContain("`forced_flow`");
    expect(macro).toContain("an event outcome that landed since the previous `data`\nslot touches a holding");
    const world = morning.indexOf("World overnight");
    expect(morning.indexOf('header "Events"')).toBeGreaterThan(world);
    expect(morning.indexOf('header "Events"')).toBeLessThan(morning.indexOf("Open by naming the timeframe"));
  });

  test("the morning read opens with the macro short block and judges three X items", () => {
    expect(morning).toContain('"Macro read <date> close"');
    expect(morning.indexOf("World overnight")).toBeLessThan(morning.indexOf("Open by naming the timeframe"));
    expect(morning).toContain('Required section "What your X accounts said"');
    expect(morning).toContain("true, false or unknown");
  });
});

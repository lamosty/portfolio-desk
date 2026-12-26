import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bookLevelKey, bookStressKey, planStepCheck,
  type BookLevel, type BookPlanStep, type BookStress,
} from "../src/agreement-types";
import { levelStepCheckBlock, matchingWaitingSteps, waitingStepDescription } from "../src/plan-step-trigger";

const REPO = join(import.meta.dir, "..");

test("agreement-types preserves canonical level/stress keys and planStepCheck", () => {
  const l1: BookLevel = { symbol: "FICX", op: "below", level: 42.5, basis: "close", note: "Synthetic sell line", until: "2027-02-28" };
  const l2: BookLevel = { symbol: "FICY", op: "above", level: 100, basis: "touch", note: "Synthetic touch" };
  expect(bookLevelKey(l1)).toBe(JSON.stringify(["FICX", "below", 42.5, "close", "2027-02-28"]));
  expect(bookLevelKey(l2)).toBe(JSON.stringify(["FICY", "above", 100, "touch", null]));

  const cases: Array<[BookStress, string]> = [
    [{ subject: "market", class: "index", symbols: ["SPY", "QQQ"], note: "Synthetic index", until: "2027-02-28T22:00:00Z" }, "index"],
    [{ subject: "ficx", class: "stock", symbols: ["FICX"], note: "Synthetic stock", until: "2027-02-28T22:00:00Z" }, "stock:FICX"],
    [{ subject: "compute", class: "theme", symbols: ["FICX", "FICY", "FICZ"], note: "Synthetic theme", until: "2027-02-28T22:00:00Z" }, "theme:compute"],
    [{ subject: "coin", class: "crypto", symbols: ["BTC-USD"], note: "Synthetic crypto", until: "2027-02-28T22:00:00Z" }, "BTC-USD"],
  ];
  for (const [entry, key] of cases) expect(bookStressKey(entry)).toBe(key);

  const step: BookPlanStep = {
    id: "step-1", title: "Synthetic buy", symbol: "FICX", sizePctNav: 2,
    date: "2027-01-15", state: "waiting", condition: "After trigger",
  };
  expect(planStepCheck(step, () => undefined).state).toBe("not_checked");
  expect(planStepCheck({ ...step, state: "done" }, () => undefined).state).toBe("not_required");
});

test("plan-step-trigger filters waiting steps and formats lead check block", () => {
  const steps: BookPlanStep[] = [
    { id: "linked", title: "Synthetic linked", symbol: "FICX", sizePctNav: 2, date: "2027-01-15", state: "waiting", condition: "After level", ideaId: "idea-1" },
    { id: "washout", title: "Synthetic washout", symbol: "FICY", sizePctNav: 1.5, date: "2027-01-15", state: "waiting", condition: "After a washout" },
    { id: "results", title: "Synthetic results", symbol: "FICX", sizePctNav: 2, date: "2027-01-15", state: "waiting", condition: "After results" },
  ];
  expect(matchingWaitingSteps(steps, { kind: "level", ideaId: "idea-1", symbol: "OTHER" }).map(s => s.id)).toEqual(["linked"]);
  expect(matchingWaitingSteps(steps, { kind: "washout" }).map(s => s.id)).toEqual(["washout"]);
  expect(waitingStepDescription(steps[0]!)).toBe("Synthetic linked (FICX; 2% of the portfolio)");
  const block = levelStepCheckBlock([steps[0]!], "level alarm at 2027-01-15T15:00:00.000Z");
  expect(block).toContain("Synthetic linked (FICX; 2% of the portfolio)");
  expect(block).toContain("Start a check pair before answering the owner.");
});

test("extracted pure-type modules and step trigger do not import src/book.ts", () => {
  const files = [
    "src/agreement-types.ts",
    "src/plan-step-trigger.ts",
    "src/projection.ts",
    "src/breadth-watch.ts",
    "src/chart-svg.ts",
    "src/ladder.ts",
    "src/outside-dates.ts",
    "src/play-money.ts",
    "src/play-money-watch.ts",
    "src/results-prep.ts",
    "src/signs.ts",
    "src/store.ts",
    "src/web/calendar.ts",
  ];
  for (const rel of files) {
    const src = readFileSync(join(REPO, rel), "utf8");
    expect(src, `${rel} should not import src/book`).not.toMatch(/['"](\.\.?\/)+(src\/)?book['"]/);
  }
});

import { expect, test } from "bun:test";
import { queueStressWake, takeStressWake, STRESS_QUEUE_LIMIT, validStressWake, type StressWakeState } from "../src/stress-wake";

const minute = 60_000;
test("queued lines combine without mutating caller state; subjects have separate budgets", () => {
  const original: StressWakeState = {};
  const queued = queueStressWake(original, "old coins", ["One.", "Two."]);
  const taken = takeStressWake(queued, "old coins", 0);
  expect(original).toEqual({}); expect(queued["old coins"]!.queued).toEqual(["One.", "Two."]);
  expect(taken.message).toBe("One.\nTwo.");
  expect(takeStressWake(queueStressWake(taken.state, "market", ["Other."]), "market", 1).message).toBe("Other.");
});

test("10-minute spacing and 3-per-hour ceiling retain lines until eligible", () => {
  let state: StressWakeState = {};
  const step = (at: number, line?: string) => {
    if (line) state = queueStressWake(state, "old coins", [line]);
    const r = takeStressWake(state, "old coins", at * minute); state = r.state; return r.message;
  };
  expect(step(0, "A")).toBe("A"); expect(step(1, "B")).toBeUndefined();
  expect(step(9, "C")).toBeUndefined(); expect(step(10)).toBe("B\nC");
  expect(step(20, "D")).toBe("D"); expect(step(30, "E")).toBeUndefined();
  expect(step(59)).toBeUndefined(); expect(step(60)).toBe("E");
});

test("urgent bypasses both limits, includes queued lines, and counts toward later wakes", () => {
  let state: StressWakeState = {};
  for (const at of [0, 1, 2, 3]) {
    const r = takeStressWake(state, "old coins", at * minute, ["Urgent."]); state = r.state;
    expect(r.message).toBe("Urgent.");
  }
  state = queueStressWake(state, "old coins", ["Waiting."]);
  expect(takeStressWake(state, "old coins", 40 * minute).message).toBeUndefined();
  const urgent = takeStressWake(state, "old coins", 41 * minute, ["New urgent."]);
  expect(urgent.message).toBe("New urgent.\nWaiting."); expect(urgent.state["old coins"]!.sent).toHaveLength(5);
});

test("bounded queue drops oldest with a visible count and state validates", () => {
  const state = queueStressWake({}, "old coins", Array.from({ length: STRESS_QUEUE_LIMIT + 2 }, (_, n) => `Line ${n}`));
  expect(state["old coins"]!.queued[0]).toBe("Line 2"); expect(state["old coins"]!.dropped).toBe(2);
  expect(takeStressWake(state, "old coins", 0).message).toContain("2 older queued lines were dropped");
  expect(validStressWake(state)).toBe(true); expect(validStressWake({ a: { sent: ["bad"], queued: [], dropped: 0 } })).toBe(false);
});

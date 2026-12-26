import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { CoploraCallError } from "../src/coplora-client";
import { brokerTopicStep, inAskWindow, TOPIC_KEY, type TopicState } from "../scripts/broker-topic";
import { useTimeZone } from "./fixtures/time-zone";

useTimeZone("Europe/Berlin");
const host = hostname().split(".")[0];
const lead = { host: "sample", engine: "claude" as const, id: "00000000-0000-4000-8000-000000000001" };
const signal = AbortSignal.timeout(5000);
// Tuesday 2031-06-03 09:00 desk time (summer time, UTC+2).
const tue0900 = Date.parse("2031-06-03T07:00:00Z"), min = 60_000;

function fakeBoard(initial?: string) {
  let state = initial;
  const writes: Record<string, unknown>[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    expect(name).toBe("topic");
    expect(args).toMatchObject({ ...lead, key: TOPIC_KEY });
    if (!("state" in args)) {
      if (state === undefined) throw new CoploraCallError("Coplora returned HTTP 404.", 404);
      return { topics: [{ key: TOPIC_KEY, state }] };
    }
    writes.push(args); state = String(args.state);
    return { ok: true };
  };
  return { call, writes, state: () => state };
}

function every15(status: string, from: number, minutes: number): [string, number][] {
  const out: [string, number][] = [];
  for (let m = 0; m <= minutes; m += 15) out.push([status, from + m * min]);
  return out;
}

async function run(statuses: [string, number][], board: ReturnType<typeof fakeBoard>, start: TopicState = { downSince: null, lastSeen: null, opened: false }) {
  let state = start;
  const actions: string[] = [];
  for (const [status, at] of statuses) {
    const step = await brokerTopicStep(status as any, state, lead, at, board.call, signal);
    state = step.state; actions.push(step.action);
  }
  return { state, actions };
}

test("ask window is weekdays 07:00 to 22:00 desk time", () => {
  expect(inAskWindow(tue0900)).toBe(true);
  expect(inAskWindow(Date.parse("2031-06-03T04:59:00Z"))).toBe(false); // 06:59
  expect(inAskWindow(Date.parse("2031-06-03T19:59:00Z"))).toBe(true); // 21:59
  expect(inAskWindow(Date.parse("2031-06-03T20:00:00Z"))).toBe(false); // 22:00
  expect(inAskWindow(Date.parse("2031-06-07T08:00:00Z"))).toBe(false); // Saturday 10:00
});

test("opens one needs-you topic after two hours down and closes it when connected", async () => {
  const board = fakeBoard();
  const readings: [string, number][] = [];
  for (let m = 0; m <= 150; m += 15) readings.push(["not_running", tue0900 + m * min]);
  const down = await run(readings, board);
  expect(down.actions.filter(a => a === "opened")).toHaveLength(1);
  expect(down.actions.indexOf("opened")).toBe(8); // 120 minutes after the first down reading
  expect(board.writes[0]).toMatchObject({ state: "needs-you", title: `Start IB Gateway on ${host} and log in`, answers: ["Done", "It didn't work"] });
  expect(String(board.writes[0]!.note)).toContain(`isn't running on ${host}`);
  const back = await run([["ok", tue0900 + 165 * min], ["ok", tue0900 + 180 * min]], board, down.state);
  expect(back.actions).toEqual(["closed", "none"]);
  expect(board.state()).toBe("done");
  expect(board.writes).toHaveLength(2);
});

test("an already open topic is left alone, then closed on recovery", async () => {
  const board = fakeBoard("needs-you");
  const r = await run([...every15("disconnected", tue0900, 135), ["ok", tue0900 + 150 * min]], board);
  expect(r.actions.slice(7)).toEqual(["none", "already-open", "none", "closed"]);
  expect(board.writes).toEqual([expect.objectContaining({ state: "done" })]);
});

test("a topic the owner closed while still down is not reopened in the same outage", async () => {
  const board = fakeBoard();
  const first = await run(every15("not_running", tue0900, 120), board);
  expect(first.actions.at(-1)).toBe("opened");
  board.writes.length = 0;
  await board.call("topic", { ...lead, key: TOPIC_KEY, state: "done" });
  board.writes.length = 0;
  const later = await run([["not_running", tue0900 + 135 * min], ["not_running", tue0900 + 150 * min]], board, first.state);
  expect(later.actions).toEqual(["none", "none"]);
  expect(board.writes).toHaveLength(0);
});

test("no ask outside the window, and the unwatched night keeps the outage's first reading", async () => {
  const board = fakeBoard();
  const evening = Date.parse("2031-06-03T18:00:00Z"); // 20:00
  const r = await run(every15("not_running", evening, 135), board);
  expect(r.actions.every(a => a === "none")).toBe(true); // two hours passes at 22:00, outside the window
  const morning = Date.parse("2031-06-04T05:00:00Z"); // 07:00 next day, after an unwatched night
  const next = await run(every15("not_running", morning, 30), board, r.state);
  expect(next.state.downSince).toBe(evening);
  expect(next.actions).toEqual(["opened", "none", "none"]);
  expect(String(board.writes[0]!.note)).toContain("down since Tue 3 Jun, 20:00");
});

test("recovery without an outage reads nothing, and a missing topic is not closed", async () => {
  const board = fakeBoard();
  expect((await run([["ok", tue0900]], board)).actions).toEqual(["none"]);
  const r = await run([["unreachable", tue0900], ["ok", tue0900 + 15 * min]], board);
  expect(r.actions).toEqual(["none", "none"]);
  expect(board.writes).toHaveLength(0);
});

test("a chat-link lead files and reads the topic by chat number alone", async () => {
  const calls: Record<string, unknown>[] = [];
  let state: string | undefined;
  const call = async (_name: string, args: Record<string, unknown>) => {
    calls.push(args);
    if (!("state" in args)) { if (state === undefined) throw new CoploraCallError("Coplora returned HTTP 404.", 404); return { topics: [{ key: TOPIC_KEY, state }] }; }
    state = String(args.state); return { ok: true };
  };
  let s: TopicState = { downSince: null, lastSeen: null, opened: false };
  for (let m = 0; m <= 120; m += 15) s = (await brokerTopicStep("not_running", s, { chat: 4242 }, tue0900 + m * min, call, signal)).state;
  expect((await brokerTopicStep("ok", s, { chat: 4242 }, tue0900 + 135 * min, call, signal)).action).toBe("closed");
  expect(calls.map(a => a.state ?? "read")).toEqual(["read", "needs-you", "read", "done"]);
  for (const args of calls) {
    expect(args).toMatchObject({ chat: 4242, key: TOPIC_KEY });
    for (const key of ["host", "engine", "id"]) expect(Object.hasOwn(args, key)).toBe(false);
  }
});

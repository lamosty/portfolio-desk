import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { resetHttpFixture } from "./fixtures/http-state";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGREEMENTS_FILE, agreementsStoreSchema, emptyAgreementsStore, initAgreements, writeAgreements, type AgreementsStore } from "../src/agreements";
import { readEventState, runEventPoll, type EventNotice } from "../src/event-watch";
import { pollRegistration } from "./fixtures/registration";
import { saveLevelJson } from "../src/level-watch";

const now = Date.parse("2026-10-21T18:00:00Z");
const event = { id: "filing", type: "sec_registration" as const, company: "Example Labs", note: "Review filing.", until: "2030-12-31", tag: "desk" as const };
const revMap = new Map<string, number>();
function setEvents(root: string, events: AgreementsStore["events"]) {
  const rev = revMap.get(root) ?? 0;
  if (rev === 0) {
    const store = emptyAgreementsStore("2026-10-21T18:00:00Z");
    store.events = events;
    initAgreements(root, store, { actor: "test", source: "synthetic", now: "2026-10-21T18:00:00Z" });
    revMap.set(root, 1);
  } else {
    writeAgreements(root, cur => ({ ...cur, events }), {
      expectedRevision: rev, actor: "test", op: "replace", id: `ev-${rev}`, source: "synthetic", now: "2026-10-21T18:01:00Z",
    });
    revMap.set(root, rev + 1);
  }
}
async function fixture(fn: (root: string, set: (events: AgreementsStore["events"]) => void) => unknown) {
  resetHttpFixture();
  const root = mkdtempSync(join(tmpdir(), "desk-events-"));
  setEvents(root, [event]);
  try { await fn(root, rows => setEvents(root, rows)); } finally { revMap.delete(root); rmSync(root, { recursive: true, force: true }); }
}
function poll(root: string, extra: Partial<Parameters<typeof runEventPoll>[0]> = {}, beforeReply?: () => void) {
  return pollRegistration({ root, now, signal: new AbortController().signal,
    send: async () => "accepted", ...extra }, event.company, beforeReply);
}

test("a filing fires once and suppresses phone delivery", () => fixture(async (root) => {
  const sent: EventNotice[] = [], channels: string[] = [];
  const status = await poll(root, { send: async (channel, notice) => {
    channels.push(channel); sent.push(notice);
    expect(readEventState(root).notices[0]!.channels[channel]).toBe("uncertain");
    return "accepted";
  } });
  expect(channels).toEqual(["lead"]); expect(sent).toHaveLength(1);
  expect(readEventState(root).notices[0]!.channels.telegram).toBe("suppressed");
  expect(sent[0]!.text).toContain(event.note);
  expect(status.errors).toEqual([]); expect(status.delivery).toEqual([]);
  expect(JSON.parse(readFileSync(join(root, "event-watch-status.json"), "utf8")).asOf).toBe(new Date(now).toISOString());
}));

test("a trigger/title pair fires once across polls, note edits and removal/readdition", () => fixture(async (root, set) => {
  let sent = 0; const send = async () => { sent++; return "accepted" as const; };
  await poll(root, { send }); await poll(root, { send });
  set([]); await poll(root, { send });
  set([{ ...event, note: "A revised reason." }]); await poll(root, { send });
  expect(sent).toBe(1); expect(readEventState(root).notices).toHaveLength(1);
  set([{ ...event, id: "another-trigger" }]); await poll(root, { send });
  expect(sent).toBe(2); expect(readEventState(root).notices).toHaveLength(2);
}));

test("until is inclusive in Berlin and an expired event does not fire", () => fixture(async (root, set) => {
  set([{ ...event, until: "2026-10-20" }]);
  expect((await poll(root)).events).toBe(0); expect(readEventState(root).notices).toEqual([]);
  set([{ ...event, until: "2026-10-21" }]);
  await poll(root); expect(readEventState(root).notices).toHaveLength(1);
}));

test("invalid events fail schema validation and corrupt agreements.json arms nothing", () => fixture(async (root) => {
  for (const bad of [{ ...event, until: "2026-02-30" }, { ...event, type: "unknown" }, { ...event, company: "" }, { ...event, extra: true }, { ...event, until: undefined }]) {
    expect(agreementsStoreSchema.safeParse({ ...emptyAgreementsStore("2026-10-21T18:00:00Z"), events: [event, bad] }).success).toBe(false);
  }
  writeFileSync(join(root, AGREEMENTS_FILE), "{corrupt", "utf8");
  const status = await poll(root); expect(status.errors).toHaveLength(1); expect(readEventState(root).notices).toEqual([]);
}));

test("failed and uncertain agent deliveries never replay and never use the phone", () => fixture(async (root) => {
  let sent = 0;
  const send = async (channel: string) => { sent++; if (channel === "telegram") throw new Error("Outcome unknown"); return "failed" as const; };
  await poll(root, { send }); await poll(root, { send }); expect(sent).toBe(1);
  const state = readEventState(root); expect(state.notices[0]!.channels).toEqual({ telegram: "suppressed", lead: "failed" });
  state.notices[0]!.channels.lead = "sending"; saveLevelJson(root, "event-watch-state.json", state);
  const status = await poll(root, { send }); expect(sent).toBe(1); expect(status.delivery[0]!.channels.lead).toBe("uncertain");
}));

test("untyped notices are refused", () => fixture(async root => {
  await poll(root);
  const state = readEventState(root);
  expect(state.notices).toHaveLength(1);
  saveLevelJson(root, "event-watch-state.json", { ...state, notices: [{ ...state.notices[0], type: undefined }] });
  expect(() => readEventState(root)).toThrow();
}));

test("corrupt state is retained and blocks all fetches/sends; malformed channel states also fail closed", () => fixture(async (root) => {
  const path = join(root, "event-watch-state.json"); writeFileSync(path, "broken"); let fetched = false;
  const status = await poll(root, {}, () => { fetched = true; });
  expect(status.errors[0]!.message).toContain("retained unchanged"); expect(fetched).toBe(false); expect(readFileSync(path, "utf8")).toBe("broken");
  writeFileSync(path, JSON.stringify({ version: 1, notices: [{ channels: { telegram: "pending", lead: "unknown" } }] }));
  expect(() => readEventState(root)).toThrow();
}));

test("removing a trigger during the fetch prevents dispatch", () => fixture(async (root, set) => {
  let sent = 0;
  await poll(root, { send: async () => { sent++; return "accepted"; } }, () => set([]));
  expect(sent).toBe(0);
}));

test("script uses flock and saves broken-store and corrupt-state findings with exit 0", () => fixture(async (root, set) => {
  const preload = join(root, "fetch.ts"); writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("Offline"); };');
  set([]);
  // Run inside the lock boundary so the fixture fetch preload reaches this process.
  const script = readFileSync(join(import.meta.dir, "../scripts/event-watch.ts"), "utf8"); expect(script).toContain('"flock", "-n", "-E", "0"');
  const lockedRun = async () => {
    const child = Bun.spawn([process.execPath, "--preload", preload, join(import.meta.dir, "../scripts/event-watch.ts"), "--locked"],
      { env: { ...process.env, DESK_DATA_DIR: root }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text(); await new Response(child.stderr).text();
    return { code: await child.exited, output };
  };
  expect(await lockedRun()).toEqual({ code: 0, output: "" });
  writeFileSync(join(root, AGREEMENTS_FILE), "{corrupt", "utf8"); expect((await lockedRun()).code).toBe(0);
  writeFileSync(join(root, "event-watch-state.json"), "broken"); expect((await lockedRun()).code).toBe(0);
  expect(JSON.parse(readFileSync(join(root,"event-watch-status.json"),"utf8")).errors.length).toBeGreaterThan(0);
}));

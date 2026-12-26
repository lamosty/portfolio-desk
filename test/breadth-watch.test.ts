import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBreadthState, readBreadthWatch, runBreadthPoll, type BreadthPollOptions } from "../src/breadth-watch";
import type { Bar } from "../src/data/bars";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";

const now = Date.parse("2026-10-30T08:00:00Z"), signal = new AbortController().signal;
function source(date: string, above: number, covered = 100, onRead = () => {}) {
  const dates = Array.from({ length: 50 }, (_, i) => new Date(Date.parse(date) - (49 - i) * 864e5).toISOString().slice(0, 10));
  const members = Array.from({ length: 100 }, (_, i) => `S${i}`);
  return () => ({ dates, members, readHistories: () => {
    onRead();
    return new Map(members.map((s, i) => [s, i < covered ? dates.map((date, j): Bar => ({ date, close: j === 49 ? i < above ? 101 : 99 : 100 })) : []]));
  } });
}
async function fixture(fn: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "desk-breadth-watch-"));
  initAgreements(root, emptyAgreementsStore(), { actor: "test", source: "synthetic" });
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const poll = (root: string, date: string, reading: number, send: BreadthPollOptions["send"], extra: Partial<BreadthPollOptions> = {}) => runBreadthPoll({ root, now, signal, source: source(date, reading), send, ...extra });

test("missing and malformed agreements suppress breadth evaluation, delivery and disarming", async () => {
  for (const corrupt of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "desk-breadth-unavailable-"));
    if (corrupt) writeFileSync(join(root, "agreements.json"), "{invalid");
    const statePath = join(root, "breadth-watch-state.json"), before = JSON.stringify(readBreadthState(root));
    writeFileSync(statePath, before);
    const sends: string[] = [];
    let reads = 0;
    const status = await poll(root, "2026-10-20", 29, async channel => { sends.push(channel); return "accepted"; }, { source: source("2026-10-20", 29, 100, () => { reads++; }) });
    expect(sends).toEqual([]);
    expect(reads).toBe(0);
    expect(status.error).toContain("Agreements unavailable");
    expect(readFileSync(statePath, "utf8")).toBe(before);
    expect(readBreadthState(root)).toMatchObject({ earlyArmed: true, alertArmed: true });
  }
});

test("hysteresis sends once at 29, stays quiet at 28 and 36, rearms above 36, then fires again", () => fixture(async root => {
  const sends: string[] = [];
  const send: BreadthPollOptions["send"] = async (channel) => {
    const saved = readBreadthState(root);
    expect(saved.earlyArmed).toBe(false); expect(saved.alertArmed).toBe(false);
    // The exact channel intent is on disk before any transport is called.
    const pending = JSON.parse(readFileSync(join(root, "breadth-watch-state.json"), "utf8")).episodes.at(-1).attempts;
    expect(pending.find((a: any) => a.channel === channel).outcome).toBe("sending");
    sends.push(channel); return "accepted";
  };
  expect((await poll(root, "2026-10-20", 29, send)).status).toBe("alert sent");
  await poll(root, "2026-10-21", 28, send);
  await poll(root, "2026-10-22", 36, send);
  expect(sends).toEqual(["lead", "telegram"]);
  await poll(root, "2026-10-23", 37, send);
  expect(readBreadthState(root)).toMatchObject({ earlyArmed: true, alertArmed: true, episodes: [{ started: "2026-10-20", rearmed: "2026-10-23" }] });
  await poll(root, "2026-10-24", 29, send);
  expect(sends).toEqual(["lead", "telegram", "lead", "telegram"]);
  expect(readBreadthState(root).episodes).toHaveLength(2);
  expect(lstatSync(join(root, "breadth-watch-state.json")).mode & 0o777).toBe(0o600);
}));

test("33 is a lead-only early note and 31 sends nothing to the owner", () => fixture(async root => {
  const sends: { channel: string; text: string }[] = [];
  const send: BreadthPollOptions["send"] = async (channel, notice) => { sends.push({ channel, text: notice.text }); return "accepted"; };
  expect((await poll(root, "2026-10-20", 33, send)).status).toBe("early note sent");
  await poll(root, "2026-10-21", 31, send);
  expect(sends).toEqual([{ channel: "lead", text: "33% of US stocks were above their 50-day average at the October 20 close; washout alert at 30%. Coverage: 100 of 100 tracked stocks; minimum 95%." }]);
  await poll(root, "2026-10-22", 30, send);
  expect(sends.map(s => s.channel)).toEqual(["lead", "telegram"]);
  expect(sends[1]!.text).toContain("October 22 close: check the washout plan.");
}));

test("coverage under 95 percent is unknown, changes no retained state and can recover on the same close", () => fixture(async root => {
  let sends = 0;
  const send: BreadthPollOptions["send"] = async () => { sends++; return "accepted"; };
  await poll(root, "2026-10-20", 40, send);
  const before = readFileSync(join(root, "breadth-watch-state.json"), "utf8");
  const unknown = await poll(root, "2026-10-21", 1, send, { source: source("2026-10-21", 1, 94) });
  expect(unknown).toMatchObject({ status: "not known", reading: null, coverage: { covered: 94, members: 100, fraction: .94 } });
  expect(readFileSync(join(root, "breadth-watch-state.json"), "utf8")).toBe(before);
  expect(readBreadthWatch(root).status?.status).toBe("not known"); expect(sends).toBe(0);
  await poll(root, "2026-10-21", 29, send);
  expect(sends).toBe(2);
}));

test("an evaluated close never recalculates or sends twice, including when data is revised", () => fixture(async root => {
  let reads = 0, sends = 0;
  const send: BreadthPollOptions["send"] = async () => { sends++; return "accepted"; };
  await poll(root, "2026-10-20", 40, send);
  const status = await poll(root, "2026-10-20", 29, send, { source: source("2026-10-20", 29, 100, () => reads++) });
  expect(status.reading).toBe(40); expect(reads).toBe(0); expect(sends).toBe(0);
}));

test("corrupt, contradictory and unreadable state stops every send without replacing evidence", () => fixture(async root => {
  let sends = 0;
  const send: BreadthPollOptions["send"] = async () => { sends++; return "accepted"; };
  const file = join(root, "breadth-watch-state.json");
  for (const text of ["{ broken", JSON.stringify({ version: 1, earlyArmed: true, alertArmed: true, episodes: [] }), JSON.stringify({ version: 1, lastEvaluatedDate: "2026-10-20", reading: 29, coverage: { covered: 100, members: 100, fraction: 1 }, earlyArmed: true, alertArmed: true, episodes: [{ started: "2026-10-20", attempts: [{ kind: "alert", channel: "telegram", day: "2026-10-20", reading: 29, at: new Date(now).toISOString(), text: "Already sent", outcome: "accepted" }] }] })]) {
    writeFileSync(file, text);
    expect((await poll(root, "2026-10-21", 29, send))).toMatchObject({ status: "not known", error: expect.any(String) });
    expect(readFileSync(file, "utf8")).toBe(text);
  }
  rmSync(file); symlinkSync(join(root, "missing"), file);
  expect((await poll(root, "2026-10-21", 29, send)).status).toBe("not known");
  expect(readBreadthWatch(root).status?.error).toContain("cannot be read"); expect(sends).toBe(0);
}));

test("uncertain or interrupted sends are never replayed on the same or next close", () => fixture(async root => {
  let ownerSends = 0;
  const send: BreadthPollOptions["send"] = async channel => { if (channel === "telegram") { ownerSends++; throw new Error("unknown receipt"); } return "accepted"; };
  await poll(root, "2026-10-20", 29, send);
  expect(readBreadthState(root).episodes[0]!.attempts[1]!.outcome).toBe("uncertain");
  const state = readBreadthState(root); state.episodes[0]!.attempts[1]!.outcome = "sending";
  writeFileSync(join(root, "breadth-watch-state.json"), JSON.stringify(state));
  const status = await poll(root, "2026-10-20", 29, send);
  expect(status.error).toContain("will not be retried");
  await poll(root, "2026-10-21", 28, send);
  expect(ownerSends).toBe(1);
  expect(readBreadthState(root).episodes[0]!.attempts[1]!.outcome).toBe("uncertain");
}));

test("dry runs calculate a real reading but write and send nothing", () => fixture(async root => {
  let sends = 0;
  for (const reading of [29, 33]) {
    const status = await poll(root, "2026-10-20", reading, async () => { sends++; return "accepted"; }, { dryRun: true });
    expect(status.reading).toBe(reading); expect(sends).toBe(0);
    expect(status.error).toBeUndefined();
    expect(() => lstatSync(join(root, "breadth-watch-state.json"))).toThrow();
    expect(() => lstatSync(join(root, "breadth-watch-status.json"))).toThrow();
  }
}));

test("dry runs still report real retained failed or uncertain deliveries without changing them", async () => {
  for (const outcome of ["failed", "uncertain"] as const) await fixture(async root => {
    await poll(root, "2026-10-20", 33, async () => outcome);
    const stateBefore = readFileSync(join(root, "breadth-watch-state.json"), "utf8");
    const statusBefore = readFileSync(join(root, "breadth-watch-status.json"), "utf8");
    let sends = 0;
    // A new owner trigger is simulated, alongside the real earlier failed lead note.
    const status = await poll(root, "2026-10-21", 29, async () => { sends++; return "accepted"; }, { dryRun: true });
    expect(status.reading).toBe(29); expect(sends).toBe(0);
    expect(status.error).toContain("failed or its delivery is uncertain");
    expect(readFileSync(join(root, "breadth-watch-state.json"), "utf8")).toBe(stateBefore);
    expect(readFileSync(join(root, "breadth-watch-status.json"), "utf8")).toBe(statusBefore);
  });
});


test("a first unknown close leaves no armed state behind and can become known later", () => fixture(async root => {
  let sends = 0;
  const send: BreadthPollOptions["send"] = async () => { sends++; return "accepted"; };
  await poll(root, "2026-10-20", 1, send, { source: source("2026-10-20", 1, 94) });
  expect(() => lstatSync(join(root, "breadth-watch-state.json"))).toThrow();
  await poll(root, "2026-10-20", 29, send);
  expect(sends).toBe(2);
}));

test("the shared source excludes hidden and inverse members while retaining the stored calendar", () => fixture(async root => {
  mkdirSync(join(root, "market-history"));
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "universes.json", omlDir: "legacy" }));
  writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: { first: ["AAA", "AAA"], second: ["BBB"], _hidden: ["HIDDEN"], inverse: ["INV"] } }));
  writeFileSync(join(root, "market-history", "bench.json"), JSON.stringify({ series: { TRADES: [
    { date: "2026-10-22", close: 100 }, { date: "2026-10-23", close: 90 }, { date: "2026-10-26", close: 80 },
  ] } }));
  const child = Bun.spawn([process.execPath, "-e", `
    import {deskBreadthSource} from "./src/calc/breadth";
    import {withCachedData} from "./src/data/access";
    globalThis.fetch=()=>{throw new Error("Network forbidden");};
    const source=withCachedData(()=>deskBreadthSource());
    console.log(JSON.stringify({members:source.members,dates:source.dates}));
  `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: join(root, "legacy") }, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(JSON.parse(output)).toEqual({ members: ["AAA", "BBB"], dates: ["2026-10-22", "2026-10-23", "2026-10-26"] });
}));

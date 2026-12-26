import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { floorHitKey, floorHits, floorWatchText, runFloorWatch, type FloorHit, type FloorWatchRow, type FloorWatchOptions } from "../src/floor-watch";
import { FLOOR_HEADER, notifyFloorLead } from "../src/level-notify";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
useFictionalCoplora();

const week = "2025-03-14", signal = new AbortController().signal;
const zone = { price: 100, role: "floor" as const, touches: 3, firstTouch: "2024-01-05", lastTouch: "2025-03-07" };
const row = (symbol = "AAA", close = 102): FloorWatchRow => ({ symbol, close, asOfWeek: week, floor: zone, nextFloor: null, rangeZones: [],
  trend: { direction: "mixed" }, averages: [{ periods: 50, value: 110, distancePct: -7.3 }, { periods: 200, value: 80, distancePct: 27.5 }] });
const previous = (close = 105) => ({ ...row("AAA", close), asOfWeek: "2025-03-07" });
test("near includes a close on the floor through three percent above, never below or unqualified", () => {
  for (const close of [100, 102, 103]) expect(floorHits(row("AAA", close), undefined, week)[0]?.kind).toBe("near");
  for (const close of [99, 103.01]) expect(floorHits(row("AAA", close), undefined, week)).toHaveLength(0);
  expect(floorHits({ ...row(), floor: { ...zone, touches: 1 } }, undefined, week)).toHaveLength(0);
  expect(floorHits({ ...row(), floor: { ...zone, label: "old ceiling, now floor" } }, undefined, week)).toHaveLength(1);
  expect(floorHits({ ...row(), floor: null, rangeZones: [{ ...zone, role: "ceiling", label: "old floor, now overhead" }] }, undefined, week)).toHaveLength(0);
  const tiny = floorHits({ ...row("SMALL", .000101), floor: { ...zone, price: .0001 } }, undefined, week)[0]!;
  expect(floorWatchText([tiny])).toContain("$0.0001");
  expect(floorHitKey(tiny)).not.toBe(floorHitKey({ ...tiny, zonePrice: .00012 }));
});
test("only the main floor and range bottom qualify, with touches at least 52 weeks apart", () => {
  const short = { ...zone, firstTouch: "2024-03-15", lastTouch: "2025-03-07" };
  expect(floorHits({ ...row(), floor: short }, undefined, week)).toHaveLength(0);
  expect(floorHits({ ...row(), floor: { ...short, lastTouch: "2025-03-14" } }, undefined, week)).toHaveLength(1);
  expect(floorHits({ ...row(), floor: { ...short, label: "old ceiling, now floor" } }, undefined, week)).toHaveLength(0);
  expect(floorHits({ ...row(), floor: null, nextFloor: zone }, undefined, week)).toHaveLength(0);
  expect(floorHits({ ...row(), floor: null, range: { bottom: 100 }, rangeZones: [zone] }, undefined, week)).toHaveLength(1);
  expect(floorHits({ ...row(), floor: null, range: { bottom: 80 }, rangeZones: [zone] }, undefined, week)).toHaveLength(0);
  const context = { ...row(), floor: null, belowRange: { low: 100, high: 102, weeks: 3 } };
  expect(floorHits(context, undefined, week)).toHaveLength(0);
});
test("broke uses a previously known floor and the immediately preceding completed week's close", () => {
  const current = { ...row("AAA", 95), floor: null };
  expect(floorHits(current, previous(100), week)).toMatchObject([{ kind: "broke", zonePrice: 100, weeklyClose: 95 }]);
  expect(floorHits(current, previous(99), week)).toHaveLength(0);
  expect(floorHits(current, { ...previous(), asOfWeek: "2025-02-28" }, week)).toHaveLength(0);
  expect(floorHits(current, { ...previous(), floor: null }, week)).toHaveLength(0);
  expect(floorHits({ ...current, close: 100 }, previous(), week)).toHaveLength(0);
  expect(floorHits(current, undefined, week)).toHaveLength(0);
});
test("older, missing and future weeks cannot alert; holiday weeks match by calendar week", () => {
  for (const asOfWeek of [null, "2025-03-07", "2025-03-21"]) expect(floorHits({ ...row(), asOfWeek }, previous(), week)).toHaveLength(0);
  expect(floorHits({ ...row(), asOfWeek: "2026-04-02" }, undefined, "2026-04-03")).toHaveLength(1);
});
function setup(root: string, rows = [row()]): FloorWatchOptions {
  return { root, now: "2025-03-15T12:00:00Z", signal,
    prepare: async () => ({ rows, prior: new Map(), holdings: new Set(["AAA"]), names: { AAA: "Example Corp" }, creditsUsed: 0 }),
    image: async symbol => `/fictional/${symbol}.png`, send: async () => "accepted", failure: async () => "accepted" };
}
test("one dispatch per symbol, zone, kind and week; private events and state survive reruns", async () => {
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    const o = setup(root), messages: string[] = []; o.send = async text => { messages.push(text); return "accepted"; };
    const first = await runFloorWatch(o), second = await runFloorWatch(o);
    expect(first.hits).toHaveLength(1); expect(first.hits[0]!.isHolding).toBe(true); expect(second.hits).toHaveLength(0); expect(messages).toHaveLength(1);
    const events = readFileSync(join(root, "floor-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(events).toEqual([{ symbol: "AAA", week, kind: "near", zonePrice: 100, touches: 3, weeklyClose: 102, isHolding: true }]);
    for (const file of ["floor-events.jsonl", "floor-watch-state.json", "floor-watch-status.json"]) expect(statSync(join(root, file)).mode & 0o777).toBe(0o600);
    expect(messages[0]).toContain("Example Corp (AAA) near $100");
    const details = readFileSync(join(root, `floor-watch-${week}.txt`), "utf8");
    expect(details).toContain("3 touches 2024-01-05–2025-03-07");
    expect(details).toContain("50w $110 (-7.3%)"); expect(details).toContain("200w $80.0 (+27.5%)");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("near alerts on first observation and re-entry, while every near week is recorded once", async () => {
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    let sends = 0;
    const run = async (now: string, at: string, close: number, priorAt: string, priorClose: number, price = 100) => {
      const o = setup(root); o.now = now;
      o.prepare = async () => ({ rows: [{ ...row("AAA", close), asOfWeek: at, floor: { ...zone, price } }],
        prior: new Map([["AAA", { ...row("AAA", priorClose), asOfWeek: priorAt }]]), holdings: new Set<string>(), names: {}, creditsUsed: 0 });
      o.send = async () => { sends++; return "accepted"; };
      return runFloorWatch(o);
    };
    expect((await run("2025-03-15T12:00:00Z", "2025-03-14", 102, "2025-03-07", 102)).hits).toHaveLength(1);
    expect((await run("2025-03-22T12:00:00Z", "2025-03-21", 103, "2025-03-14", 102, 100.5)).hits).toHaveLength(0);
    expect((await run("2025-03-22T12:00:00Z", "2025-03-21", 103, "2025-03-14", 102, 100.5)).hits).toHaveLength(0);
    expect((await run("2025-03-29T12:00:00Z", "2025-03-28", 102, "2025-03-21", 103)).hits).toHaveLength(0);
    expect((await run("2025-04-05T12:00:00Z", "2025-04-04", 104, "2025-03-28", 102)).hits).toHaveLength(0);
    expect((await run("2025-04-12T12:00:00Z", "2025-04-11", 102, "2025-04-04", 104)).hits).toHaveLength(1);
    expect(sends).toBe(2);
    const events = readFileSync(join(root, "floor-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(events.map(e => e.week)).toEqual(["2025-03-14", "2025-03-21", "2025-03-28", "2025-04-11"]);
    expect(events.every(e => e.kind === "near")).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("an existing near alert needs the immediately prior completed week above three percent to re-arm", async () => {
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    await runFloorWatch(setup(root));
    for (const prior of [undefined, { ...row("AAA", 110), asOfWeek: "2025-03-07" }, { ...row("AAA", 99), asOfWeek: week }]) {
      const o = setup(root); o.now = "2025-03-22T12:00:00Z";
      o.prepare = async () => ({ rows: [{ ...row(), asOfWeek: "2025-03-21" }], prior: prior ? new Map([["AAA", prior]]) : new Map(), holdings: new Set<string>(), names: {}, creditsUsed: 0 });
      o.send = async () => { throw new Error("Unexpected repeat near alert"); };
      const status = await runFloorWatch(o); expect(status.hits).toHaveLength(0); expect(status.errors).toHaveLength(0);
    }
    expect(readFileSync(join(root, "floor-events.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("stale rows remain in status; no hit sends no message and no failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    const o = setup(root, [{ ...row(), asOfWeek: "2025-03-07" }, row("FAR", 120)]);
    o.send = async () => { throw new Error("unexpected send"); }; o.failure = async () => { throw new Error("unexpected failure notice"); };
    const status = await runFloorWatch(o);
    expect(status.rowsEvaluated).toBe(1); expect(status.staleRows).toEqual([{ symbol: "AAA", asOfWeek: "2025-03-07" }]);
    expect(status.delivery).toBe("none"); expect(status.errors).toHaveLength(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("all hits remain in one short message with at most six pictures", async () => {
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    const rows = Array.from({ length: 20 }, (_, i) => row(`EX${i}`)), o = setup(root, rows); let calls = 0, pictures = 0;
    o.image = async s => { pictures++; return `/fictional/${s}.png`; };
    o.send = async (text, files) => {
      calls++; expect(`${FLOOR_HEADER}\n\n${text}`.length).toBeLessThanOrEqual(3500); expect(files).toHaveLength(6); expect(files[0]).toEndWith(".txt");
      for (const r of rows) expect(text).toContain(r.symbol);
      return "accepted";
    };
    const status = await runFloorWatch(o); expect(status.hits).toHaveLength(20); expect(calls).toBe(1); expect(pictures).toBe(5); expect(status.errors).toHaveLength(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("crowded messages retain every hit, while holdings and then nearest floors lead pictures and details", async () => {
  const crowd: FloorHit[] = Array.from({ length: 95 }, (_, i) => ({ ...floorHits(row(`EX${i}`), undefined, week)[0]!, name: `Fictional Company Number ${i}` }));
  const text = floorWatchText(crowd); expect(`${FLOOR_HEADER}\n\n${text}`.length).toBeLessThanOrEqual(3500);
  for (const h of crowd) expect(text).toMatch(new RegExp(`\\b${h.symbol}\\b`));
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    const o = setup(root, [row("FAR", 103), row("NEAR", 100.1), row("HELD", 102)]), images: string[] = [];
    o.prepare = async () => ({ rows: [row("FAR", 103), row("NEAR", 100.1), row("HELD", 102)], prior: new Map(), holdings: new Set(["HELD"]), names: {}, creditsUsed: 0 });
    o.image = async symbol => { images.push(symbol); return `/fictional/${symbol}.png`; };
    const status = await runFloorWatch(o); expect(status.hits.map(h => h.symbol)).toEqual(["HELD", "NEAR", "FAR"]); expect(images).toEqual(["HELD", "NEAR", "FAR"]);
    expect(statSync(join(root, `floor-watch-${week}.txt`)).mode & 0o777).toBe(0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("preparation and delivery failures use only the job failure route, and uncertain sends are not replayed", async () => {
  for (const prepareFails of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
    try {
      const o = setup(root); let notices = 0, sends = 0;
      if (prepareFails) o.prepare = async () => { throw new Error("Fictional saved data failure"); };
      o.send = async () => { sends++; return "uncertain"; };
      o.failure = async text => { notices++; expect(text).toContain("Floor watch failed"); return "accepted"; };
      expect((await runFloorWatch(o)).errors).toHaveLength(1); expect(notices).toBe(1); expect(sends).toBe(prepareFails ? 0 : 1);
      if (!prepareFails) { expect((await runFloorWatch(o)).hits).toHaveLength(0); expect(sends).toBe(1); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
test("a picture failure still records every detected hit and routes the error without sending the alert", async () => {
  const root = mkdtempSync(join(tmpdir(), "floor-watch-"));
  try {
    const o = setup(root); let sends = 0, failures = 0;
    o.image = async () => { throw new Error("Fictional render failure"); };
    o.send = async () => { sends++; return "accepted"; };
    o.failure = async () => { failures++; return "accepted"; };
    const status = await runFloorWatch(o);
    expect(status.hits).toHaveLength(1); expect(status.errors).toHaveLength(1);
    expect(readFileSync(join(root, "floor-events.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(sends).toBe(0); expect(failures).toBe(1);
    expect((await runFloorWatch(o)).hits).toHaveLength(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("floor lead header, total length and attachment cap use the existing native send route", async () => {
  const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111", files = Array.from({ length: 8 }, (_, i) => `/fictional/${i}.png`);
  let calls = 0;
  const call = async (name: string, args: Record<string, unknown>) => { calls++; expect(name).toBe("send"); expect(args.text).toBe(`${FLOOR_HEADER}\n\nSynthetic floors.`); expect(args.files).toEqual(files.slice(0, 6)); return { ok: true }; };
  expect(await notifyFloorLead(link, "Synthetic floors.", files, signal, call)).toBe("accepted");
  expect(await notifyFloorLead(link, "x".repeat(3500), [], signal, call)).toBe("failed"); expect(calls).toBe(1);
  const hits = floorHits(row(), previous(), week); expect(floorWatchText(hits)).toContain("Favorites");
});

import "./fixtures/scoring-config";
import { config } from "../src/config";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FredError } from "../src/data/fred";
import { macroStatusFile, readMacroSeries, type MacroRow, type MacroSeriesSpec } from "../src/data/macro-series";
import { MacroSourceError, type MacroSourceReader } from "../src/data/macro-sources";
import { MacroUsageError, runMacroCollection } from "../scripts/collect-macro-series";

const now = () => Date.parse("2026-03-06T18:00:00Z");
const rows: MacroRow[] = [{ date: "2026-03-04", value: 1.5 }, { date: "2026-03-05", value: 1.6 }];
function recording(answer: (spec: MacroSeriesSpec) => MacroRow[] = () => rows) {
  const asked: [string, string | undefined][] = [];
  const reader: MacroSourceReader = async (spec, start) => { asked.push([spec.key, start]); return answer(spec); };
  return { asked, readers: { ecb: reader, fred: reader, bundesbank: reader, yahoo: reader } };
}
async function withDir(work: (dataDir: string) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-macro-collect-"));
  const cfg = config(), old = cfg.ownTermsSources;
  try { cfg.ownTermsSources = ["yahoo"]; await work(dataDir); } finally { cfg.ownTermsSources = old; rmSync(dataDir, { recursive: true, force: true }); }
}

test("the daily run asks each series from its look-back day, the backfill from the source's beginning", () => withDir(async dataDir => {
  const daily = recording();
  const result = await runMacroCollection([], { dataDir, now, readers: daily.readers });
  expect(daily.asked).toEqual([
    ["eurusd", "2026-02-24"], ["de2y", undefined], ["brent", "2026-02-24"],
    ["eu-gas", "2026-02-24"], ["wti", "2026-02-24"],
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.lines.at(-1)).toBe("Macro series: 5 read, 3 live only, 0 failed; 10 values added, 0 changed; newest 2026-03-05.");
  const backfill = recording();
  const again = await runMacroCollection(["--backfill"], { dataDir, now, readers: backfill.readers });
  expect(backfill.asked.every(([, start]) => start === undefined)).toBe(true);
  expect(again.status.mode).toBe("backfill");
  expect(again.lines.at(-1)).toBe("Macro series backfill: 5 read, 3 live only, 0 failed; 0 values added, 0 changed; newest 2026-03-05.");
}));

test("one failing source and live-only sources stop no other series, and the status file says which", () => withDir(async dataDir => {
  const { readers } = recording();
  readers.fred = async () => { throw new FredError("API key missing"); };
  readers.ecb = async () => { throw new MacroSourceError("ECB HTTP 503."); };
  // A runtime error's own text may hold an address; only the desk's own reasons are kept.
  readers.bundesbank = async () => { throw new Error("fetch failed for https://example.invalid/data?api_key=synthetic"); };
  const result = await runMacroCollection([], { dataDir, now, readers });
  expect(result.exitCode).toBe(1);
  expect(result.lines.at(-1)).toBe("Macro series: 3 read, 3 live only, 2 failed; 6 values added, 0 changed; newest 2026-03-05.");
  const file = macroStatusFile(dataDir), text = readFileSync(file, "utf8");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(text)).toEqual({ attempted: { eurusd: null, de2y: null, brent: "2026-03-05", "eu-gas": "2026-03-05", wti: "2026-03-05" }, ranAt: "2026-03-06T18:00:00.000Z", mode: "daily", series: {
    eurusd: { state: "failed", added: 0, changed: 0, error: "ECB HTTP 503." },
    us2y: { state: "live-only", added: 0, changed: 0 },
    de2y: { state: "failed", added: 0, changed: 0, error: "Unexpected failure." },
    brent: { state: "ok", added: 2, changed: 0, lastDate: "2026-03-05" },
    "brent-spot": { state: "live-only", added: 0, changed: 0 },
    "eu-gas": { state: "ok", added: 2, changed: 0, lastDate: "2026-03-05" },
    "eu-gas-monthly": { state: "live-only", added: 0, changed: 0 },
    wti: { state: "ok", added: 2, changed: 0, lastDate: "2026-03-05" },
  } });
  for (const out of [text, result.lines.join("\n")]) { expect(out).not.toContain("https://"); expect(out).not.toContain("api_key"); }
  expect(readMacroSeries(dataDir, "eurusd")).toBeNull();
  expect(readMacroSeries(dataDir, "wti")!.rows).toEqual(rows);
}));

test("a reply that does not parse fails its series; an empty reply is read with nothing added", () => withDir(async dataDir => {
  const { readers } = recording(spec => spec.key === "brent" ? [{ date: "2026-03-09", value: 70 }] : []);
  const result = await runMacroCollection([], { dataDir, now, readers });
  expect(result.status.series.brent).toEqual({ state: "failed", added: 0, changed: 0, error: "brent: the row for 2026-03-09 is dated after the fetch day." });
  expect(result.status.series.wti).toEqual({ state: "ok", added: 0, changed: 0 });
  expect(result.lines.at(-1)).toBe("Macro series: 4 read, 3 live only, 1 failed; 0 values added, 0 changed; no values saved. No rows returned for eurusd, de2y, eu-gas, wti.");
}));

test("an empty or older response and an intentional skip cannot promote old rows to new coverage", () => withDir(async dataDir => {
  const full = recording();
  await runMacroCollection([], { dataDir, now, readers: full.readers });
  const later = () => now() + 864e5;
  const before = readMacroSeries(dataDir, "wti");
  const empty = await runMacroCollection(["--only", "wti"], { dataDir, now: later, readers: recording(() => []).readers });
  expect(empty.status.attempted).toEqual({ wti: null });
  expect(empty.lines.at(-1)).toContain("No rows returned for wti.");
  expect(readMacroSeries(dataDir, "wti")).toEqual(before);
  const old = await runMacroCollection(["--only", "wti"], { dataDir, now: later, readers: recording(() => [{ date: "2026-03-03", value: 1 }]).readers });
  expect(old.status.attempted).toEqual({ wti: "2026-03-03" });
  expect(old.status.series.wti?.lastDate).toBe("2026-03-05");
  expect(old.status.series.eurusd?.lastDate).toBe("2026-03-05");
  config().ownTermsSources = [];
  const skip = await runMacroCollection(["--only", "wti"], { dataDir, now: later, readers: full.readers });
  expect(skip.status.attempted).toEqual({});
  expect(skip.status.series.wti).toBeUndefined();
  expect(skip.status.series.eurusd?.lastDate).toBe("2026-03-05");
}));

test("--only runs one series and keeps the others' last states; a wrong argument is a usage error", () => withDir(async dataDir => {
  const first = recording();
  first.readers.fred = async () => { throw new FredError("API key missing"); };
  await runMacroCollection([], { dataDir, now, readers: first.readers });
  const second = recording(() => [{ date: "2026-03-05", value: 1.7 }]);
  const result = await runMacroCollection(["--only", "eurusd"], { dataDir, now, readers: second.readers });
  expect(second.asked).toEqual([["eurusd", "2026-02-24"]]);
  expect(result.lines).toEqual(["eurusd: 0 added, 1 changed, newest 2026-03-05.", "Macro series: 1 read, 0 live only, 0 failed; 0 values added, 1 changed; newest 2026-03-05."]);
  expect(result.status.series.us2y).toEqual({ state: "live-only", added: 0, changed: 0 });
  expect(Object.keys(result.status.series)).toHaveLength(8);
  await expect(runMacroCollection(["--only", "gold"], { dataDir, now, readers: second.readers })).rejects.toBeInstanceOf(MacroUsageError);
  await expect(runMacroCollection(["--daily"], { dataDir, now, readers: second.readers })).rejects.toBeInstanceOf(MacroUsageError);
}));

test("a Yahoo opt-out removes inherited success, leaves independent readers on and keeps FRED live only", () => withDir(async dataDir => {
  const cfg = config(), old = cfg.ownTermsSources;
  try {
    cfg.ownTermsSources = ["yahoo"];
    const prior = recording();
    await runMacroCollection([], { dataDir, now, readers: prior.readers });
    cfg.ownTermsSources = [];
    const current = recording();
    const partial = await runMacroCollection(["--only", "wti"], { dataDir, now, readers: current.readers });
    expect(current.asked).toEqual([]);
    expect(partial.status.series.brent).toBeUndefined();
    expect(partial.status.series.eurusd?.state).toBe("ok");
    expect(partial.lines.join(" ")).toContain("Yahoo is off");
    const result = await runMacroCollection([], { dataDir, now, readers: current.readers });
    expect(current.asked.map(([k]) => k)).toEqual(["eurusd", "de2y"]);
    expect(result.status.series.wti).toBeUndefined();
    expect(result.status.excluded).toEqual(["brent", "eu-gas", "wti"]);
    expect(result.lines.at(-1)).toContain("3 live only");
    expect(result.exitCode).toBe(0);
  } finally { cfg.ownTermsSources = old; }
}));

import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACRO_SERIES, macroSeriesFile, macroSeriesSpec, macroSeriesTable, mergeMacroSeries, readMacroSeries, type MacroSeriesSpec } from "../src/data/macro-series";

const spec = macroSeriesSpec("eurusd")!;
const at = "2026-03-06T18:00:00Z";
function withRoot(work: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "desk-macro-store-"));
  try { work(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("the list holds the eight series with their windows, and the doc table follows it", () => {
  expect(MACRO_SERIES.map(s => [s.key, s.source, s.id, s.lookBackDays, s.staleAfterDays, s.currency])).toEqual([
    ["eurusd", "ecb", "EXR/D.USD.EUR.SP00.A", 10, 7, undefined],
    ["us2y", "fred", "DGS2", 10, 7, undefined],
    ["de2y", "bundesbank", "BBSIS/D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A", "all", 7, undefined],
    ["brent", "yahoo", "BZ=F", 10, 7, "USD"],
    ["brent-spot", "fred", "DCOILBRENTEU", 30, 12, undefined],
    ["eu-gas", "yahoo", "TTF=F", 10, 7, "EUR"],
    ["eu-gas-monthly", "fred", "PNGASEUUSDM", 200, 100, undefined],
    ["wti", "yahoo", "CL=F", 10, 7, "USD"],
  ]);
  expect(MACRO_SERIES.every(s => s.link.startsWith("https://") && !/key/i.test(s.link))).toBe(true);
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "jobs.md"), "utf8");
  expect(doc.split("<!-- macro-series-table -->\n")[1]?.split("\n<!-- /macro-series-table -->")[0]).toBe(macroSeriesTable());
});

test("a merge adds rows, sorts them and writes private modes with no temporary file left", () => withRoot(root => {
  const first = mergeMacroSeries(root, spec, [{ date: "2026-03-04", value: 1.0812 }, { date: "2026-03-02", value: 1.0794 }], at);
  expect(first).toEqual({ added: 2, changed: 0, lastDate: "2026-03-04" });
  const saved = readMacroSeries(root, "eurusd")!;
  expect(saved).toMatchObject({ key: "eurusd", name: spec.name, unit: spec.unit, source: "ecb", link: spec.link, fetchedAt: "2026-03-06T18:00:00.000Z" });
  expect(saved.rows).toEqual([{ date: "2026-03-02", value: 1.0794 }, { date: "2026-03-04", value: 1.0812 }]);
  expect(statSync(join(root, "macro-series")).mode & 0o777).toBe(0o700);
  expect(statSync(macroSeriesFile(root, "eurusd")).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(root, "macro-series"))).toEqual(["eurusd.json"]);
}));

test("a changed value replaces the stored one and is counted; a shorter reply shrinks nothing", () => withRoot(root => {
  mergeMacroSeries(root, spec, [{ date: "2026-03-02", value: 1.0794 }, { date: "2026-03-03", value: 1.0801 }, { date: "2026-03-04", value: 1.0812 }], at);
  expect(mergeMacroSeries(root, spec, [{ date: "2026-03-03", value: 1.0805 }, { date: "2026-03-04", value: 1.0812 }], at)).toEqual({ added: 0, changed: 1, lastDate: "2026-03-04" });
  expect(readMacroSeries(root, "eurusd")!.rows).toEqual([{ date: "2026-03-02", value: 1.0794 }, { date: "2026-03-03", value: 1.0805 }, { date: "2026-03-04", value: 1.0812 }]);
  expect(mergeMacroSeries(root, spec, [], at)).toEqual({ added: 0, changed: 0, lastDate: "2026-03-04" });
  expect(readMacroSeries(root, "eurusd")!.rows).toHaveLength(3);
}));

test("rates may be zero or negative, and are stored as given", () => withRoot(root => {
  const de2y = macroSeriesSpec("de2y")!;
  expect(mergeMacroSeries(root, de2y, [{ date: "2019-08-15", value: -0.93 }, { date: "2019-08-16", value: 0 }], at).added).toBe(2);
  expect(readMacroSeries(root, "de2y")!.rows.map(r => r.value)).toEqual([-0.93, 0]);
}));

test("a bad date, a value that is not finite, a date after the fetch day or a repeated date refuses the whole reply", () => withRoot(root => {
  mergeMacroSeries(root, spec, [{ date: "2026-03-02", value: 1.0794 }], at);
  const before = readFileSync(macroSeriesFile(root, "eurusd"), "utf8");
  for (const rows of [
    [{ date: "2026-03-03", value: 1.08 }, { date: "2026-02-30", value: 1.08 }],
    [{ date: "2026-3-3", value: 1.08 }],
    [{ date: "2026-03-03", value: Number.NaN }],
    [{ date: "2026-03-03", value: Number.POSITIVE_INFINITY }],
    [{ date: "2026-03-03", value: "1.08" as unknown as number }],
    [{ date: "2026-03-07", value: 1.08 }],
    [{ date: "2026-03-03", value: 1.08 }, { date: "2026-03-03", value: 1.09 }],
  ]) expect(() => mergeMacroSeries(root, spec, rows, at)).toThrow();
  expect(readFileSync(macroSeriesFile(root, "eurusd"), "utf8")).toBe(before);
  expect(readdirSync(join(root, "macro-series"))).toEqual(["eurusd.json"]);
}));

test("no file reads as null; a file that does not parse is an error, never an empty series", () => withRoot(root => {
  expect(readMacroSeries(root, "eurusd")).toBeNull();
  mkdirSync(join(root, "macro-series"));
  writeFileSync(macroSeriesFile(root, "eurusd"), "{");
  expect(() => readMacroSeries(root, "eurusd")).toThrow("does not parse");
  writeFileSync(macroSeriesFile(root, "eurusd"), JSON.stringify({ key: "eurusd", name: "x", unit: "x", source: "ecb", link: "x", fetchedAt: at, rows: [{ date: "2026-03-04", value: 1 }, { date: "2026-03-02", value: 1 }] }));
  expect(() => readMacroSeries(root, "eurusd")).toThrow("does not parse");
  writeFileSync(macroSeriesFile(root, "eurusd"), JSON.stringify({ key: "us2y", name: "x", unit: "x", source: "ecb", link: "x", fetchedAt: at, rows: [] }));
  expect(() => readMacroSeries(root, "eurusd")).toThrow("another key");
  expect(() => mergeMacroSeries(root, spec, [{ date: "2026-03-03", value: 1 }], at)).toThrow();
}));

test("storage rejects FRED, including legacy files beside other series", () => withRoot(root => {
  const byKey = (key: string) => macroSeriesSpec(key) as MacroSeriesSpec;
  mergeMacroSeries(root, byKey("brent"), [{ date: "2026-03-03", value: 70.1 }], at);
  expect(() => mergeMacroSeries(root, byKey("brent-spot"), [{ date: "2026-03-02", value: 69.4 }], at)).toThrow("cannot be stored");
  writeFileSync(macroSeriesFile(root, "brent-spot"), "{");
  expect(readMacroSeries(root, "brent")!.rows).toEqual([{ date: "2026-03-03", value: 70.1 }]);
  expect(readMacroSeries(root, "brent-spot")).toBeNull();
  expect(() => macroSeriesFile(root, "../brent")).toThrow();
}));

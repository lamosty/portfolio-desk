import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateIssuerDays, importIssuerInputs, issuerFlowFile, issuerFlowsCsv, parseIssuerCsv, parseIssuerInputs, readIssuerInputs, type IssuerFlowInputs, type IssuerObservation } from "../src/data/btc-issuer-flows";
import { fundFlowFile, fundFlowLine, readFundFlows } from "../src/data/btc-fund-flows";
import { importBtcIssuerFile } from "../scripts/import-btc-issuer-flows";

const dates = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06", "2026-03-09"];
const root = () => mkdtempSync(join(tmpdir(), "desk-issuer-flow-test-"));
const now = Date.parse("2026-03-10T12:00:00Z");
const observation = (session: number, fund: string, sharesOutstanding: number | null, navUsd: number | null, splitNewPerOld = 1): IssuerObservation => ({
  date: dates[session]!, fund, sharesOutstanding, navUsd, splitNewPerOld, sharesAsOf: dates[session]!, navAsOf: dates[session]!,
  source: { name: "Invented issuer", url: "https://example.com/observations.csv" },
});
const dataset = (observations: IssuerObservation[]): IssuerFlowInputs => ({ version: 1, funds: ["EXA", "EXB"], observations });
const initial = () => dataset([
  observation(0, "EXA", 10e6, 40), observation(0, "EXB", 5e6, 20),
  observation(1, "EXA", 10e6, 44), observation(1, "EXB", 5e6, 18),
  observation(2, "EXA", 10.1e6, 45), observation(2, "EXB", 4.95e6, 20),
  observation(3, "EXA", 10.05e6, 42),
  observation(4, "EXA", 20.1e6, 21, 2), observation(4, "EXB", 5e6, 21),
  observation(5, "EXA", 20.2e6, 20), observation(5, "EXB", 5e6, 22),
]);

test("all twelve expectations: missing session, late arrival, correction and duplicate replay", () => {
  const dir = root();
  const assertRows = (expected: (number | null)[][], sessions: number[]) => {
    const days = estimateIssuerDays(readIssuerInputs(dir)!);
    sessions.forEach((s, i) => {
      const d = days.find(d => d.date === dates[s])!;
      expect([d.funds.EXA, d.funds.EXB, d.reported, d.totalUsdM]).toEqual(expected[i]!);
    });
  };
  importIssuerInputs(dir, initial());
  assertRows([[null, null, 0, null], [0, 0, 2, 0], [4.5, -1, 2, 3.5], [-2.1, null, 1, null], [0, null, 1, null], [2, 0, 2, 2]], [0, 1, 2, 3, 4, 5]);
  expect(fundFlowLine(dir, now)).toContain("five-session figure unavailable");
  importIssuerInputs(dir, dataset([observation(3, "EXB", 4.9e6, 19)]));
  assertRows([[-2.1, -.95, 2, -3.05], [0, 2.1, 2, 2.1], [2, 0, 2, 2]], [3, 4, 5]);
  expect(fundFlowLine(dir, now)).toContain("(5 trading sessions) +$4.55m");
  const correction = dataset([observation(3, "EXB", 4.92e6, 19)]);
  importIssuerInputs(dir, correction);
  assertRows([[-2.1, -.57, 2, -2.67], [0, 1.68, 2, 1.68], [2, 0, 2, 2]], [3, 4, 5]);
  expect(fundFlowLine(dir, now)).toContain("(5 trading sessions) +$4.51m");
  const before = readFileSync(issuerFlowFile(dir), "utf8");
  expect(importIssuerInputs(dir, correction)).toMatchObject({ added: 0, changed: 0, stored: 12 });
  expect(readFileSync(issuerFlowFile(dir), "utf8")).toBe(before);
  expect(statSync(issuerFlowFile(dir)).mode & 0o777).toBe(0o600);
});

test("explicit nulls, mismatched dates, whole-session gaps and unknown splits remain missing", () => {
  const input = initial();
  input.observations.find(r => r.fund === "EXA" && r.date === dates[1])!.navAsOf = dates[0]!;
  input.observations.find(r => r.fund === "EXB" && r.date === dates[1])!.sharesOutstanding = null;
  const days = estimateIssuerDays(input);
  expect(days[1]!.funds).toEqual({ EXA: null, EXB: null });
  expect(days[2]!.funds.EXB).toBeNull();
  const dir = root(); importIssuerInputs(dir, input);
  importIssuerInputs(dir, dataset([observation(5, "EXB", null, 22)]));
  expect(fundFlowLine(dir, now)).toContain("full figure unavailable (1 of 2 supplied funds reported)");
  const gap = initial(); gap.observations = gap.observations.filter(r => r.date !== dates[4]);
  expect(estimateIssuerDays(gap).at(-1)!.funds).toEqual({ EXA: null, EXB: null });
  const split = initial(); split.observations.find(r => r.fund === "EXA" && r.date === dates[4])!.splitNewPerOld = null;
  expect(estimateIssuerDays(split)[4]!.funds.EXA).toBeNull();
});

test("holiday closes are consecutive, reverse splits are neutral and unknown calendar years are withheld", () => {
  const a = { ...observation(0, "EXA", 1000, 10), date: "2026-12-24", sharesAsOf: "2026-12-24" };
  const b = { ...observation(1, "EXA", 100, 110, .1), date: "2026-12-28", sharesAsOf: "2026-12-28", navAsOf: "2026-12-28" };
  expect(estimateIssuerDays({ version: 1, funds: ["EXA"], observations: [a, b] })[1]!.totalUsdM).toBe(0);
  expect(estimateIssuerDays({ version: 1, funds: ["EXA"], observations: [
    { ...a, sharesOutstanding: 333 }, { ...b, sharesOutstanding: 33.3 },
  ] })[1]!.funds.EXA).toBe(0);
  const later = { ...b, date: "2028-01-03", sharesAsOf: "2028-01-03", navAsOf: "2028-01-03" };
  expect(estimateIssuerDays({ version: 1, funds: ["EXA"], observations: [b, later] })[1]!.totalUsdM).toBeNull();
});

test("legacy file is read with attribution, never rewritten or combined with issuer estimates", () => {
  const dir = root(), legacy = JSON.stringify({ version: 1, source: "old file header", days: dates.slice(0, 5).map(date => ({ date, funds: { EXA: 10, EXB: 0 }, totalUsdM: 10,
    link: "https://example.com/historical-post", postedAt: `${date}T22:00:00Z`, readAt: `${date}T23:00:00Z` })) });
  writeFileSync(fundFlowFile(dir), legacy);
  expect(readFundFlows(dir)[0]!.source).toBe("farside");
  expect(fundFlowLine(dir, now)).toContain("historical Farside posts");
  importIssuerInputs(dir, dataset(initial().observations.filter(r => r.date === dates[4] || r.date === dates[5])));
  expect(fundFlowLine(dir, now)).toContain("five-session figure unavailable");
  expect(fundFlowLine(dir, now)).toContain("issuer share-count estimates");
  expect(readFileSync(fundFlowFile(dir), "utf8")).toBe(legacy);
  writeFileSync(issuerFlowFile(dir), "{");
  expect(fundFlowLine(dir, now)).toContain("unreadable; figures unavailable");
});

test("validation rejects ambiguous aliases, duplicates, missing fields and non-finite numbers before writing", () => {
  expect(() => parseIssuerInputs({ ...initial(), funds: ["ARKB", "TBIT"] })).toThrow();
  const row = observation(0, "EXA", 100, 10);
  expect(() => parseIssuerInputs(dataset([row, row]))).toThrow();
  expect(() => parseIssuerInputs(dataset([{ ...row, navUsd: Infinity }]))).toThrow();
  expect(() => parseIssuerInputs(dataset([{ ...row, navAsOf: undefined } as unknown as IssuerObservation]))).toThrow();
  expect(() => estimateIssuerDays(dataset([
    { ...row, sharesOutstanding: Number.MAX_VALUE }, observation(1, "EXA", 100, 10, 2),
  ]))).toThrow("overflowed");
  const dir = root(), file = join(dir, "input.json");
  writeFileSync(file, JSON.stringify(initial()));
  expect(importBtcIssuerFile(["--file", file], dir)).toMatchObject({ added: 11 });
  expect(() => importBtcIssuerFile(["--file", file], "")).toThrow("Usage:");
  expect(() => importBtcIssuerFile(["--file", issuerFlowFile(dir)], dir)).toThrow("separate input");
});

test("reported rows retain their sources and missing fund columns cannot certify a complete day", () => {
  const dir = root(), days = dates.slice(1).map(date => ({ date, funds: { EXA: 1, EXB: 0 } as Record<string, number>, totalUsdM: 1,
    source: "farside", link: "https://example.com/post", postedAt: `${date}T22:00:00Z`, readAt: `${date}T23:00:00Z` }));
  const save = () => writeFileSync(fundFlowFile(dir), JSON.stringify({ version: 1, days }));
  save();
  expect(fundFlowLine(dir, now)).toContain("(5 trading sessions) +$5m");
  days[2]!.source = "Other supplied source"; save();
  expect(readFundFlows(dir)[2]!.source).toBe("Other supplied source");
  expect(fundFlowLine(dir, now)).toContain("five-session figure unavailable");
  delete days[4]!.funds.EXB; save();
  expect(fundFlowLine(dir, now)).toContain("full figure unavailable (1 of 2 listed funds reported)");
});

test("CSV import and dollar export work end to end using only a named local file", () => {
  const dir = root(), path = join(dir, "issuer-observations.csv"), out = join(dir, "expected-flows.csv");
  const input = initial(); input.observations.push(observation(3, "EXB", 4.92e6, 19));
  const csv = "fund,date,sharesOutstanding,navUsd,sharesAsOf,navAsOf,splitNewPerOld,sourceName,sourceUrl\n"
    + input.observations.map(r => [r.fund, r.date, r.sharesOutstanding, r.navUsd, r.sharesAsOf, r.navAsOf, r.splitNewPerOld, r.source.name, r.source.url].join(",")).join("\n");
  writeFileSync(path, csv);
  expect(parseIssuerCsv(csv).observations).toHaveLength(12);
  expect(importBtcIssuerFile(["--file", path, "--output", out], dir)).toMatchObject({ added: 12 });
  expect(readFileSync(out, "utf8")).toBe(issuerFlowsCsv(readIssuerInputs(dir)!));
  expect(readFileSync(out, "utf8")).toEndWith("2026-03-09,2000000,0,2,2000000,4510000\n");
  expect(() => parseIssuerCsv(csv.replace(",10000000,", ",oops,"))).toThrow();
});

import "./fixtures/scoring-config";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, ownTerms } from "../src/config";
import { assembleThemes, refreshThemes, type ThemeETFConfig } from "../src/data/etf-holdings";
import { loadThemes } from "../src/calc/themes";
import { loadThemeStrengthMemberships } from "../src/data/theme-strength-membership";
import { sentimentEventCompanies } from "../src/data/sentiment-events";
import { politeFetch } from "../src/data/polite-http";
import { cdsWatch, refreshCds, CDS_OFF } from "../src/data/dtcc-cds";
import { grokXSettings } from "../src/data/grok-x";

let dir: string, originalDir: string, originalFetch: typeof fetch, requests: number;
beforeEach(() => {
  originalDir = process.env.DESK_DATA_DIR!;
  process.env.DESK_DATA_DIR = dir = mkdtempSync(join(tmpdir(), "desk-own-terms-"));
  originalFetch = globalThis.fetch;
  requests = 0;
  globalThis.fetch = (async () => { requests++; throw new Error("Unexpected request"); }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.DESK_DATA_DIR = originalDir;
  expect(requests).toBe(0);
});

for (const value of [["unknown"], ["fred-copies"], "yahoo", null]) {
  test(`config rejects invalid ownTermsSources ${JSON.stringify(value)}`, () => {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ownTermsSources: value }));
    expect(() => config()).toThrow("Invalid desk.config.json ownTermsSources");
  });
}

test("without a list Global X is absent before and after refreshing a saved basket", async () => {
  const mapping: ThemeETFConfig = { funds: { QYLD: { issuer: "globalx", name: "Synthetic", url: "https://www.globalxetfs.com/funds/qyld/" } },
    themes: { proxy: { label: "Proxy", funds: ["QYLD"] } }, unsupportedThemes: {} };
  const prior = assembleThemes(mapping, [{ etf: "QYLD", issuer: "globalx", symbols: ["TSTA"], excluded: {}, fundName: "Synthetic",
    rawFile: join(import.meta.dir, "fixtures/theme-holdings/globalx.csv"), asOf: "2026-09-30", sourceUrl: "https://www.globalxetfs.com/funds/qyld",
    retrievedAt: "2026-10-01T06:00:00Z", sha256: "synthetic" }], "2026-10-01T06:00:00Z");
  mkdirSync(join(dir, "sources"));
  writeFileSync(join(dir, "sources/issuer-universes.json"), JSON.stringify(prior));
  expect(loadThemes().universes).toEqual({});
  expect(loadThemeStrengthMemberships({ dataDir: dir, mapping }).baskets[0]?.unavailableReason).toContain("global-x");
  // An old, incomplete source tag must not re-enable a mapped basket.
  const untagged = JSON.parse(JSON.stringify(prior));
  delete untagged.sources[0].issuer;
  delete untagged.universeMeta.proxy.sources[0].issuer;
  writeFileSync(join(dir, "sources/issuer-universes.json"), JSON.stringify(untagged));
  expect(loadThemes().universes).toEqual({});
  expect(loadThemeStrengthMemberships({ dataDir: dir, mapping }).baskets[0]?.unavailableReason).toContain("global-x");
  const weights = sentimentEventCompanies(dir);
  expect(weights.missing.some(m => m.reason.includes("global-x"))).toBe(true);
  expect(weights.candidates.every(c => c.fund !== "QYLD")).toBe(true);
  const refreshed = await refreshThemes(mapping, dir, fetch, async () => {}, { allowUnavailable: true });
  expect(refreshed.sources).toEqual([]);
  expect(refreshed.unsupportedThemes.proxy).toContain("global-x");
});

test("an empty installation uses none of the five optional sources", async () => {
  for (const key of ["global-x", "project-eleven", "yahoo"] as const) expect(ownTerms(key)).toBe(false);
  expect(grokXSettings(undefined).settings).toBeUndefined();
  expect(grokXSettings({ handles: ["synthetic"] }).settings).toBeUndefined();
  expect(cdsWatch().names).toEqual([]);
  expect(await refreshCds(dir, "2026-12-21T07:00:00Z", new AbortController().signal)).toEqual({ unavailable: CDS_OFF });
});

test("one private profile can retain all five sources", () => {
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({
    ownTermsSources: ["global-x", "project-eleven", "yahoo"],
    grokX: { enabled: true, handles: ["synthetic"], pinnedHandles: ["@synthetic"] },
    creditSwaps: { names: [{ key: "syn", name: "Synthetic", match: "^Synthetic$" }] },
  }));
  const c = config() as ReturnType<typeof config> & { grokX?: import("../src/data/grok-x").GrokXConfig };
  for (const key of ["global-x", "project-eleven", "yahoo"] as const) expect(ownTerms(key)).toBe(true);
  expect(cdsWatch().names[0]?.key).toBe("syn");
  expect(grokXSettings(c.grokX).settings).toMatchObject({ handles: ["synthetic"], pinnedHandles: ["synthetic"] });
});

test("Yahoo permission is checked before the transport and before a warm HTTP cache", async () => {
  let starts = 0;
  const policy = { stateDir: join(dir, "http"), cacheMs: 60000,
    fetch: async (_url: string, _init: RequestInit) => { starts++; return Response.json({ synthetic: true }); } };
  const get = () => politeFetch("https://query1.finance.yahoo.com/v8/finance/chart/SYNTH", {}, policy);
  await expect(get()).rejects.toThrow("Yahoo Finance is off");
  expect(starts).toBe(0);
  config().ownTermsSources = ["yahoo"];
  expect(ownTerms("global-x")).toBe(false);
  expect((await get()).ok).toBe(true);
  config().ownTermsSources = [];
  await expect(get()).rejects.toThrow("Yahoo Finance is off");
  expect(starts).toBe(1);
});

test("warm Yahoo histories are withheld without disturbing independent demo data or fetching", async () => {
  const { readFedContracts } = await import("../src/data/fed-path");
  const { realHistory, realHistoryFile } = await import("../src/web/market-history");
  const { frontMonthWtiCloses } = await import("../src/web/prices");
  const { readVixCurve, savedVixCloses, vixCurveView } = await import("../src/data/vix-curve");
  const cfg = config();
  const fed = join(dir, "cache", "fed-path"), tape = join(dir, "cache", "market-real");
  mkdirSync(fed, { recursive: true }); mkdirSync(tape, { recursive: true });
  const point = { date: "2030-05-31", close: 95.72 };
  writeFileSync(join(fed, "ZQM30.CBT.json"), JSON.stringify({ at: Date.now(), symbol: "ZQM30.CBT", closes: [point] }));
  for (const [symbol, source] of [["CL=F","Yahoo"], ["TEST","synthetic"]] as const) {
    const row = { ...point, provenance: { source } };
    writeFileSync(join(tape, encodeURIComponent(symbol) + ".json"), JSON.stringify(realHistoryFile(symbol, "USD", [row], point.date)));
  }
  expect(realHistory("TEST")?.bars[0]?.close).toBe(point.close);
  expect(realHistory("CL=F")).toBeUndefined();
  expect(await frontMonthWtiCloses(new AbortController().signal)).toBeUndefined();
  expect((await readFedContracts(["2030-06"], Date.now() + 1000))[0]).toMatchObject({ closes: [], missing: expect.stringContaining("off") });
  expect(readVixCurve()).toBeUndefined();
  expect(savedVixCloses()).toEqual([]);
  expect(vixCurveView()).toMatchObject({ unavailable: expect.stringContaining("off") });
  cfg.ownTermsSources = ["yahoo"];
  expect(realHistory("CL=F")?.bars[0]?.close).toBe(point.close);
  expect((await readFedContracts(["2030-06"], Date.now() + 1000))[0]?.closes).toEqual([point]);
});

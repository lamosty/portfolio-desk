import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeThemeStrength } from "../src/calc/theme-strength";
import { readThemeStrengthObservations, saveThemeStrengthObservation } from "../src/data/theme-strength-observations";
import { themeStrengthCoverage } from "../src/data/theme-strength";
import { expectedHistorySessions } from "../src/data/volume";

const now = "2026-12-02T02:00:00Z";
function snapshot(through = "2026-12-01", at = now) {
  const xs = expectedHistorySessions([], through, "2026-01-01").map((d, i) => ({ date: d, close: i + 100, complete: true, provenance: { source: "fixture", currency: "USD", session: "regular", adjustment: "split-adjusted" } }));
  return computeThemeStrength({ baskets: [{ key: "favorites", label: "Favorites", membershipType: "favorites", members: [{ id: "private-id", symbol: "AAA", label: "PRIVATE FAVORITE NAME" }], scopeNote: null, sources: [], unavailableReason: null, warnings: [] }], histories: new Map([["AAA", xs]]), calendarBars: xs, now: at });
}
test("capture saves one immutable first observation per real session and preserves method, cohort, inputs and breadth", () => {
  const dir = mkdtempSync(join(tmpdir(), "theme-observation-"));
  try {
    const first = saveThemeStrengthObservation(snapshot(), { dataDir: dir, observedAt: now });
    const original = readFileSync(first.file, "utf8"), changed = snapshot(); changed.baskets[0]!.avgScore = 999; changed.comparisonCohort.push("CHANGED");
    const second = saveThemeStrengthObservation(changed, { dataDir: dir, observedAt: "2026-12-05T02:00:00Z" });
    expect(first.status).toBe("saved"); expect(second.status).toBe("already_observed");
    expect(readFileSync(first.file, "utf8")).toBe(original);
    expect(second.observation.snapshot.comparisonCohort).toEqual(["AAA"]);
    expect(second.observation.snapshot.rankings[0]!.metrics.return120dPct).not.toBeNull();
    expect(second.observation.snapshot.method.parts).toHaveLength(5);
    expect(second.observation.snapshot.baskets[0]!.breadth[200]).toEqual({ above: 1, eligible: 1, total: 1, pct: 100 });
    expect(statSync(first.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "theme-strength/observations")).mode & 0o777).toBe(0o700);
    expect(readThemeStrengthObservations(dir)).toHaveLength(1);
    saveThemeStrengthObservation(snapshot("2026-12-02", "2026-12-03T02:00:00Z"), { dataDir: dir, observedAt: "2026-12-03T02:00:00Z" });
    expect(readThemeStrengthObservations(dir).map(r => r.snapshot.asOfDate)).toEqual(["2026-12-01", "2026-12-02"]);
    expect(readdirSync(join(dir, "theme-strength/observations")).sort()).toEqual(["2026-12-01.json", "2026-12-02.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("missing, future and unverified observations are refused; reads never create a history", () => {
  const dir = mkdtempSync(join(tmpdir(), "theme-observation-"));
  try {
    expect(readThemeStrengthObservations(dir)).toEqual([]); expect(readdirSync(dir)).toEqual([]);
    const empty = snapshot(); empty.asOfDate = null;
    expect(() => saveThemeStrengthObservation(empty, { dataDir: dir, observedAt: now })).toThrow("real verified settled session");
    const future = snapshot(); future.asOfDate = "2026-12-03";
    expect(() => saveThemeStrengthObservation(future, { dataDir: dir, observedAt: now })).toThrow();
    const noPrices = snapshot(); noPrices.coverage.observedSymbols = 0;
    expect(() => saveThemeStrengthObservation(noPrices, { dataDir: dir, observedAt: now })).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("observation storage refuses symlink directories and never replaces an existing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "theme-observation-")), other = mkdtempSync(join(tmpdir(), "theme-observation-other-"));
  try {
    symlinkSync(other, join(dir, "theme-strength"));
    expect(() => saveThemeStrengthObservation(snapshot(), { dataDir: dir, observedAt: now })).toThrow("owner-only");
    expect(readdirSync(other)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});
test("publishable coverage contains counts but no private member identities or prices", () => {
  const r = themeStrengthCoverage({ ...snapshot(), membershipBuiltAt: null, membershipMethod: "fixture", calendarSymbol: "SPY" });
  const text = JSON.stringify(r);
  expect(text).not.toContain("PRIVATE FAVORITE NAME"); expect(text).not.toContain("private-id"); expect(text).not.toContain("AAA"); expect(text).not.toContain('"close"');
  expect(r.basketSlots).toBe(1); expect(r.baskets[0]!.members).toBe(1);
});
test("concurrent same-session captures publish exactly one original observation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "theme-observation-race-"));
  try {
    const input = join(dir, "fixture.json"), worker = join(dir, "worker.ts");
    writeFileSync(input, JSON.stringify(snapshot()));
    const modulePath = join(import.meta.dir, "../src/data/theme-strength-observations.ts");
    writeFileSync(worker, `import{readFileSync}from'node:fs';import{saveThemeStrengthObservation}from ${JSON.stringify(modulePath)};console.log(saveThemeStrengthObservation(JSON.parse(readFileSync(process.argv[2]!,'utf8')),{dataDir:process.argv[3],observedAt:${JSON.stringify(now)}}).status);`);
    const outputs = await Promise.all(Array.from({ length: 3 }, async () => {
      const p = Bun.spawn(["bun", worker, input, dir], { stdout: "pipe", stderr: "pipe" });
      const [exit, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
      expect(exit).toBe(0); return out.trim();
    }));
    expect(outputs.filter(x => x === "saved")).toHaveLength(1);
    expect(outputs.filter(x => x === "already_observed")).toHaveLength(2);
    expect(readThemeStrengthObservations(dir)).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

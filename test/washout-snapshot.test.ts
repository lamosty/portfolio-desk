import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readWashoutSnapshot, saveWashoutSnapshot } from "../src/data/washout-snapshot";

test("washout snapshot saves complete rows and compares only identical screen scope", () => {
  const root = mkdtempSync(join(tmpdir(), "washout-snapshot-"));
  try {
    expect(readWashoutSnapshot(root)).toBeUndefined();
    const base = { evaluatedAt: "2026-10-20T22:00:00.000Z", asOf: "2026-10-20",
      scope: { universe: "explicit" as const, symbols: ["FVEX", "STNX"], minMarketCap: 30e9, minBelowHighPct: 15, nearSma200Pct: 4 },
      coverage: { requestedUniqueMembers: 2, priceCovered: 2, accountingCached: 2, eligibilityUnknown: 0 },
      rows: [{ symbol: "FVEX", company: "Firvale Systems", close: 70, distanceHighPct: -30, revenueGrowthPct: 12 }] };
    const first = saveWashoutSnapshot(base, root);
    expect(first.change).toBeNull();
    expect(readWashoutSnapshot(root)).toEqual(first);
    expect(statSync(join(root, "quality-washout.json")).mode & 0o777).toBe(0o600);
    const second = saveWashoutSnapshot({ ...base, evaluatedAt: "2026-10-21T22:00:00.000Z", asOf: "2026-10-21",
      rows: [{ ...base.rows[0]!, symbol: "STNX", company: "Stonehaven Circuits" }] }, root);
    expect(second.change).toEqual({ previousAt: base.evaluatedAt, added: ["STNX"], removed: ["FVEX"] });
    expect(readWashoutSnapshot(root)!.rows).toEqual(second.rows);
    expect(saveWashoutSnapshot(base, root)).toEqual(second); // A slow old run cannot replace a newer observation.
    expect(saveWashoutSnapshot({ ...base, evaluatedAt: "2026-10-22T22:00:00.000Z", scope: { ...base.scope, minBelowHighPct: 30 } }, root).change).toBeNull();
    const draft = join(root, "job-draft"); mkdirSync(draft);
    writeFileSync(join(draft, "baseline.json"), JSON.stringify({ liveDataDir: root }));
    saveWashoutSnapshot({ ...base, evaluatedAt: "2026-10-23T22:00:00.000Z" }, draft);
    expect(existsSync(join(draft, "quality-washout.json"))).toBe(false);
    expect(readWashoutSnapshot(draft)).toEqual(readWashoutSnapshot(root));
    const before = readFileSync(join(root, "quality-washout.json"), "utf8");
    expect(() => saveWashoutSnapshot({ ...base, rows: [{ ...base.rows[0]!, close: -1 }] }, root)).toThrow();
    expect(readFileSync(join(root, "quality-washout.json"), "utf8")).toBe(before);
    writeFileSync(join(root, "quality-washout.json"), "broken JSON");
    expect(() => readWashoutSnapshot(root)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

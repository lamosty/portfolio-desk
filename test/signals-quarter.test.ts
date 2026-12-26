import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const probe = (role: string) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-quarter-"));
  try {
    const p = Bun.spawnSync({ cmd: ["bun", "test/fixtures/signals-stakes-probe.ts", role], cwd: join(import.meta.dir, ".."),
      env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), TMPDIR: dir, SEC_USER_AGENT: "fixture-test research@example.test" } });
    expect(p.exitCode).toBe(0);
    return JSON.parse(p.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

// Each probe retains real SEC pacing. Seven probes together reach Bun's five-second
// timeout, so give each independent scenario its own test without relaxing assertions.
for (const role of ["quarter-404"]) {
  test(`${role} preserves prior-quarter filings`, () => {
    const { result: r, repeatedCount } = probe(role);
    expect(r.unpublishedQuarters).toEqual(["2026/QTR4"]);
    expect(r.indexedThrough).toBe("2026-09-29");
    expect(r.indexCoverageNote).toBe("SEC has published no 2026 Q4 daily index yet; results cover through 2026-09-29.");
    expect([r.filingsFound, r.filingsRead, repeatedCount]).toEqual([3, 3, 3]);
    expect(r.errors).toEqual([]);
    expect(r.filings.map((f: any) => f.accession).sort()).toEqual(["0009999201-26-000002", "0009999202-26-000003", "0009999202-26-000004"]);
  });
}
for (const [role, expected] of [
    ["quarter-403", "SEC EDGAR 403 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/index.json"],
    ["quarter-late-403", "SEC EDGAR 403 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/index.json"],
    ["quarter-old-403", "SEC EDGAR 403 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR3/index.json"],
    ["quarter-file-403", "SEC EDGAR 403 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/master.20261001.idx"],
    ["quarter-submission-403", "SEC EDGAR 403 for https://www.sec.gov/Archives/edgar/data/9999216/0009999201-26-000002.txt"],
    ["quarter-429", "SEC EDGAR 429 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/index.json"],
  ] as const) {
  test(`${role} remains an explicit SEC failure`, () => {
    const r = probe(role);
    expect(r.error).toBe(expected);
    expect(r.result).toBeUndefined();
    // A new-quarter 403 is still a refusal: no follow-on SEC reads or retries.
    expect(r.calls.at(-1).source).toBe(expected.split(" for ")[1]);
    expect(r.calls.filter((c: any) => c.source === r.calls.at(-1).source)).toHaveLength(1);
  });
}

test("a directory 404 after the first three UTC calendar days remains a named coverage failure", () => {
  const { result: r } = probe("quarter-late-404");
  expect(r.unpublishedQuarters).toEqual([]);
  expect(r.indexCoverageNote).toBeUndefined();
  expect(r.errors).toEqual([{ source: "https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4", error: "SEC EDGAR 404 for https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/index.json" }]);
  expect(r.filingsRead).toBe(3);
});

test("first-Q4-day stakes preserve Q3 while purchase clusters and 8-K events use submissions without any quarterly index request", () => {
  const { result: r, discovery, events, calls } = probe("quarter-other-tools");
  expect(r.unpublishedQuarters).toEqual(["2026/QTR4"]);
  expect(r.filingsRead).toBe(3);
  expect(discovery.clusters.map((c: any) => [c.symbol, c.independentPurchaseGroups, c.purchases.map((p: any) => p.valueUsd)])).toEqual([["SYNLOOM", 2, [200, 200]]]);
  expect(discovery.errors).toEqual([]);
  expect(events.filings.map((f: any) => [f.symbol, f.filed, f.items.map((i: any) => i.item)])).toEqual([["SYNLOOM", "2026-09-30", ["2.02", "9.01"]]]);
  expect(events.errors).toEqual([]);
  expect(calls.filter((c: any) => c.source.includes("QTR4")).map((c: any) => c.source)).toEqual(["https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/index.json"]);
});

test("an unpublished quarterly master index requires 404, even on the first quarter day", () => {
  const { result, calls } = probe("quarter-master-404");
  expect(result.unpublished).toBe(true);
  expect(calls).toHaveLength(1);
});
test("a quarterly master index 403 remains a refusal on the first quarter day", () => {
  const { result, error, calls } = probe("quarter-master-403");
  expect(result).toBeUndefined();
  expect(error).toBe("SEC EDGAR 403 for https://www.sec.gov/Archives/edgar/full-index/2026/QTR4/master.gz");
  expect(calls).toHaveLength(1);
});

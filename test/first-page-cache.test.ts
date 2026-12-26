import { expect, test } from "bun:test";

test("history caches isolate requests, invalidate changed files and preserve SEC cache freshness", async () => {
  const p = Bun.spawn([process.execPath, "test/fixtures/first-page-cache-probe.ts"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(0);
  expect(err).toBe("");
  expect(JSON.parse(out)).toEqual({
    status: { reused: true, same: true, benchmarkInvalidated: true, incomplete: ["2026-09-30"], rows: ["2026-09-29"], explicitMissing: true },
    nextIsFresh: true, outsideIsFresh: true, parallelIsolated: true,
    names: [{ cik: "0000000001", name: "First" }, { cik: "0000000001", name: "First" }],
    updated: { cik: "0000000001", name: "Later" }, missing: true,
    expired: { cik: "0000000001", name: "Expired" }, refreshed: { cik: "0000000001", name: "Refreshed" }, refreshes: 1, invalid: true,
  });
});

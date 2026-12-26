import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMarketCache, fileVersion } from "../src/web/market-cache";

test("Market derives once per file version, shares pending work, and recomputes after a cache reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "market-cache-")), source = join(dir, "bars.json");
  try {
    writeFileSync(source, '{"date":"2026-10-21","close":10}');
    const version = () => fileVersion([source]);
    const cache = createMarketCache();
    let builds = 0;
    const load = async () => { builds++; await Bun.sleep(10); return JSON.parse(readFileSync(source, "utf8")); };
    const [first, concurrent] = await Promise.all([cache("market", version, load), cache("market", version, load)]);
    expect(first).toEqual(concurrent); expect(builds).toBe(1);
    expect(await createMarketCache()("market", version, load)).toEqual(first);
    expect(builds).toBe(2);
    expect(readdirSync(dir)).toEqual(["bars.json"]);
    // Same date and same byte length: corrections must still invalidate.
    writeFileSync(source, '{"date":"2026-10-21","close":20}');
    expect((await cache("market", version, load)).close).toBe(20); expect(builds).toBe(3);
    unlinkSync(source);
    expect(await cache("market", version, () => null)).toBeNull();
    writeFileSync(source, '{"date":"2026-10-22","close":30}');
    expect((await cache("market", version, load)).date).toBe("2026-10-22");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Market retries failed loads and discards answers interrupted by a collector write", async () => {
  let key = "old", builds = 0;
  const cache = createMarketCache(), version = () => key;
  await expect(cache("market", version, () => { throw Error("failed"); })).rejects.toThrow("failed");
  expect(await cache("market", version, () => { key = "new"; return "interrupted"; })).toBe("interrupted");
  const load = () => { builds++; return "fresh"; };
  expect(await cache("market", version, load)).toBe("fresh");
  expect(await cache("market", version, load)).toBe("fresh");
  expect(builds).toBe(1);
});

test("Market's cached values match the original functions and update after repaired input files", async () => {
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/market-cache-probe.ts"], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe(""); expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual({ identical: true, repaired: true, holdings: true, strengthMembership: true, progressive: true, external: 0 });
});

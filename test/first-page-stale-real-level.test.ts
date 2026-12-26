import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("stale real levels keep their close date before and after the US open", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-stale-real-level-"));
  const child = Bun.spawn([process.execPath, "test/fixtures/first-page-stale-real-level-probe.ts", root], {
    cwd: join(import.meta.dir, ".."), env: process.env, stdout: "pipe", stderr: "pipe",
  });
  const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(error).toBe("");
  expect(code).toBe(0);
  for (const row of JSON.parse(out)) {
    expect(row).toMatchObject({ priceSymbol: "FICX", level: 112, closeDay: "2026-10-19", snapshotFromRealRow: false, datedHistoryRetained: true, showsCloseDay: true, showsOldMove: false });
  }
  expect(JSON.parse(out)).toHaveLength(2);
});

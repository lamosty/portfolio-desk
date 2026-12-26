import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const mode of ["ready", "expired", "pending", "wrong-account", "pacing", "invalid-again", "overlap"]) test(`saved-reference trade collection: ${mode}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-flex-collection-"));
  try {
    const fixture = mode === "overlap" ? "flex-collection-overlap-probe.ts" : "flex-collection-probe.ts";
    const child = Bun.spawn([process.execPath, `test/fixtures/${fixture}`, dir, mode], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR! },
      stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0); expect(JSON.parse(out)).toEqual({ passed: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const mode of ["ready", "still-not-ready"]) test(`a morning statement IBKR found not ready is retried once by the trades collection: ${mode}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-flex-not-ready-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/flex-not-ready-probe.ts", dir, mode], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR! },
      stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0); expect(JSON.parse(out)).toEqual({ passed: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

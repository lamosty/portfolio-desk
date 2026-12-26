import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("evening tape uses one budgeted live regular-hours batch, retains native dates and caches failures", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-site-closes-"));
  try {
    const child = Bun.spawnSync([process.execPath, "test/fixtures/site-session-close-probe.ts"], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: join(root, "desk"), OML_DIR: join(root, "legacy"),
        DESK_ENV_FILE: join(root, "absent.env"), DESK_HTTP_PACE_MS: "0", DESK_HTTP_STATE_DIR: join(root, "http"), MARKETDATA_API_TOKEN: "synthetic-test-credential" }, stdout: "pipe", stderr: "pipe" });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString().trim()).toBe("session close checks passed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

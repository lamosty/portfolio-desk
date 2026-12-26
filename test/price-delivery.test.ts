import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every probe has its own store and module cache. No private defaults, credentials,
// HOME overrides or network calls are involved; run under the kernel deny wrapper.
for (const scenario of ["leases", "temporary", "outcomes", "acceptance", "transcript_crash", "transcript_durability", "transcript_paths", "invalid_delivery_rows", "gates", "races", "failures", "legacy", "monitor", "monitor_failures", "native_protocol", "calendar", "crash_boundaries", "listener"]) {
  test(`durable alarm delivery: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "desk-delivery-proof-"));
    try {
      const child = Bun.spawn([process.execPath, "test/fixtures/price-delivery-probe.ts", root, scenario], {
        cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: root, OML_DIR: join(root, "empty-source") }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(err).toBe(""); expect(code).toBe(0);
      const result = JSON.parse(out);
      expect(result.scenario).toBe(scenario); expect(result.checks).toBeGreaterThan(0); expect(result.networkCalls).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);
}

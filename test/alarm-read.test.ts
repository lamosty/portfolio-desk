import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, cpSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";

for (const scenario of ["baseline", "acceptance", "adoption", "crash", "paths", "duplicates", "quota", "machine", "owner", "active", "uncertain", "rejected", "failed", "resume", "interrupted", "cap", "quiet", "pipeline"]) {
  test(`alarm read: ${scenario} (invented fixtures only)`, async () => {
    const root = mkdtempSync(join(tmpdir(), "desk-alarm-read-"));
    try {
      const child = Bun.spawn([process.execPath, "test/fixtures/alarm-read-probe.ts", root, scenario], {
        cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, ...Object.fromEntries(["PATH", "HOME"].flatMap(k => process.env[k] ? [[k, process.env[k]!]] : [])), DESK_DATA_DIR: join(root, "data"),
          OML_DIR: join(root, "legacy"), DESK_ENV_FILE: join(root, "empty.env") }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(err).toBe(""); expect(code).toBe(0); expect(JSON.parse(out).checks).toBeGreaterThan(0);
      if (scenario === "pipeline" && process.env.SYNTHETIC_PROOF_DIR) {
        mkdirSync(process.env.SYNTHETIC_PROOF_DIR, { recursive: true });
        for (const name of ["pipeline-substitution.json", "engine-calls.jsonl"]) cpSync(join(root, name), join(process.env.SYNTHETIC_PROOF_DIR, name));
        cpSync(join(ROOT, "scripts/run-job.sh"), join(process.env.SYNTHETIC_PROOF_DIR, "run-job.original.sh"));
        cpSync(join(root, "source/scripts/run-job.sh"), join(process.env.SYNTHETIC_PROOF_DIR, "run-job.fixture.sh"));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30000);
}

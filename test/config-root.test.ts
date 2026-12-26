import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("config preserves in-memory redirects, reloads environment selections and refuses explicit mismatches without touching home data", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-config-root-"));
  const a = join(dir, "a"), b = join(dir, "b");
  const result = Bun.spawnSync([process.execPath, "--preload", "./test/fixtures/refuse-home-data.ts", "-e", `
    const { config } = await import('./src/config');
    const initial = config();
    if (initial.dataDir !== ${JSON.stringify(a)}) throw new Error('Initial root differs.');
    initial.dataDir = ${JSON.stringify(join(dir, "redirect"))};
    if (config() !== initial || config().dataDir !== initial.dataDir) throw new Error('In-memory redirect was discarded.');
    let refused = false;
    try { config(${JSON.stringify(a)}); } catch { refused = true; }
    if (!refused) throw new Error('Explicit redirected root mismatch was accepted.');
    process.env.DESK_DATA_DIR = ${JSON.stringify(b)};
    if (config().dataDir !== ${JSON.stringify(b)}) throw new Error('Environment root change was ignored.');
    refused = false;
    try { config(${JSON.stringify(a)}); } catch { refused = true; }
    if (!refused) throw new Error('Explicit cached root mismatch was accepted.');
    process.env.DESK_DATA_DIR = ${JSON.stringify(a)};
    if (config().dataDir !== ${JSON.stringify(a)}) throw new Error('Restored root change was ignored.');
  `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: a, DESK_ENV_FILE: join(dir, "absent.env") }, stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

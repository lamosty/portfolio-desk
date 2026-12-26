import { expect, test } from "bun:test";
import { writeSourceConfig } from "./fixtures/own-terms";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function refresh(dataDir: string, status: number) {
  writeSourceConfig(dataDir);
  const script = `
    import { existsSync } from "node:fs";
    import { join } from "node:path";
    let requests = 0;
    globalThis.fetch = async () => { requests++; return new Response("Synthetic provider response", { status: ${status}, headers: { "Retry-After": "3600" } }); };
    await import("./scripts/build-themes.ts");
    console.log(JSON.stringify({ requests, built: existsSync(join(process.env.DESK_DATA_DIR, "sources/issuer-universes.json")) }));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, HOME: process.env.HOME!, PATH: process.env.PATH!, DESK_DATA_DIR: dataDir, OML_DIR: join(dataDir, "sources"),
      DESK_HTTP_STATE_DIR: join(dataDir, "http"), DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { result: JSON.parse(out), err, code };
}

test("theme refresh explains a provider pause without building themes or failing the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-theme-cli-"));
  const before = Date.now();
  try {
    const first = await refresh(dir, 429);
    expect(first.code).toBe(0);
    expect(first.result).toEqual({ requests: 1, built: false });
    expect(first.err).toMatch(/no themes were built.*Rerun bun run themes:refresh after/);
    const retryAt = first.err.match(/after (\S+)\./)![1]!;
    expect(Date.parse(retryAt)).toBeGreaterThanOrEqual(before + 3600_000);
    const paused = await refresh(dir, 429);
    expect(paused.code).toBe(0);
    expect(paused.result).toEqual({ requests: 0, built: false });
    expect(paused.err).toContain(retryAt);
  } finally { rmSync(dir, { recursive: true }); }
});

test("theme refresh still fails for an ordinary provider error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-theme-cli-"));
  try {
    const failed = await refresh(dir, 500);
    expect(failed.code).toBe(1);
    expect(failed.result).toEqual({ requests: 1, built: false });
    expect(failed.err).toContain("HTTP 500");
  } finally { rmSync(dir, { recursive: true }); }
});

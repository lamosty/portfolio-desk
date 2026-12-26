import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function probe(mode: string, id?: string) {
  const dir = mkdtempSync(join(tmpdir(), "desk-account-refresh-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/account-refresh-probe.ts", dir, mode], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, ...(id ? { DESK_IBKR_CLIENT_ID: id } : {}) }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(stdout + stderr).not.toContain("123456.78");
    expect(stdout + stderr).not.toContain("SYNTHETIC_PRIVATE_VALUE");
    const status = JSON.parse(readFileSync(join(dir, "account-refresh-status.json"), "utf8"));
    expect(Number.isFinite(Date.parse(status.checkedAt))).toBe(true);
    const files = readdirSync(dir);
    const stats = files.includes("stats.json") ? JSON.parse(readFileSync(join(dir, "stats.json"), "utf8")) : null;
    const readings = files.includes("account-readings") ? readdirSync(join(dir, "account-readings")) : [];
    return { code, stdout, stderr, status, stats, readings };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("one real liveSnapshot path saves one reading and disconnects on assigned client 32", async () => {
  const r = await probe("healthy", "32");
  expect(r.code).toBe(0);
  expect(r.status.status).toBe("connected");
  expect(r.readings).toEqual([`${r.status.readingAt.replaceAll(":", "-")}.json`]);
  expect(r.stats).toEqual({ connects: 1, disconnects: 1, downloads: 1, clientId: 32 });
  expect(r.stdout + r.stderr).toBe("");
});
for (const mode of ["offline", "timeout", "signed-out", "disconnected"]) test(`${mode} is normal, disconnects, saves no false reading and exits zero`, async () => {
  const r = await probe(mode);
  expect(r.code).toBe(0);
  expect(r.status.status).toBe("broker not connected");
  expect(r.status.readingAt).toBeUndefined();
  expect(r.readings).toEqual([]);
  expect(r.stats.connects).toBe(1);
  expect(r.stats.disconnects).toBe(1);
  expect(r.stdout + r.stderr).toBe("");
});
for (const mode of ["duplicate", "bad-data"]) test(`${mode} is unexpected, disconnects and exits one without raw values`, async () => {
  const r = await probe(mode);
  expect(r.code).toBe(1);
  expect(r.status.status).toBe("error");
  expect(r.stats.disconnects).toBe(1);
  expect(r.readings).toEqual([]);
});
test("an unrelated inherited broker id cannot collide with another client", async () => {
  const r = await probe("healthy", "2");
  expect(r.code).toBe(1);
  expect(r.status.status).toBe("error");
  expect(r.stats).toBeNull();
});

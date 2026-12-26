import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
async function probe(mode: string, previous = "", timeZone = "Europe/Berlin") {
  const dir = mkdtempSync(join(tmpdir(), "desk-broker-status-"));
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ibkr: { timeoutMs: 12000 } }));
  if (previous) { mkdirSync(join(dir, "logs")); writeFileSync(join(dir, "logs/broker-status.log"), previous); }
  const start = performance.now();
  const child = Bun.spawn([process.execPath, "test/fixtures/broker-status-probe.ts", dir, mode], {
    cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, TZ: timeZone, DESK_IBKR_CLIENT_ID: "42" }, stdout: "pipe", stderr: "pipe",
  });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code, elapsedMs: performance.now() - start, log: readFileSync(join(dir, "logs/broker-status.log"), "utf8"), stats: JSON.parse(readFileSync(join(dir, "probe-stats.json"), "utf8")) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("status appends without replacing earlier samples and uses the local offset", async () => {
  const r = await probe("connected", "2026-10-05T01:00:00-04:00 connected\n", "America/New_York");
  expect(r.code).toBe(0); expect(r.err).toBe("");
  expect(r.out).toBe("2026-10-06T01:00:00-04:00 connected\n");
  expect(r.log).toBe("2026-10-05T01:00:00-04:00 connected\n2026-10-06T01:00:00-04:00 connected\n");
});
for (const [mode, status, requests] of [["connected", "connected", 1], ["healthy-farm", "connected", 1], ["disconnected", "disconnected", 1], ["farm-ok", "disconnected", 1], ["restore", "connected", 2], ["unreachable", "unreachable", 0]] as const) {
  test(`broker status prints and appends only the existing connectivity verdict (${mode})`, async () => {
    const r = await probe(mode);
    expect(r.code).toBe(0); expect(r.err).toBe("");
    expect(r.out).toBe(`2026-10-06T07:00:00+02:00 ${status}\n`); expect(r.log).toBe(r.out);
    expect(r.stats).toEqual({ connections: 1, timeRequests: requests, disconnects: 1, clientId: 42 });
  });
}
test("a silent broker request exits successfully and logs unreachable before ten seconds", async () => {
  const r = await probe("hang");
  expect(r.code).toBe(0); expect(r.err).toBe("");
  expect(r.out).toBe("2026-10-06T07:00:00+02:00 unreachable\n"); expect(r.log).toBe(r.out);
  expect(r.elapsedMs).toBeLessThan(10000);
  expect(r.stats.timeRequests).toBe(1);
}, 12000);

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function probe(mode: string) {
  const root = mkdtempSync(join(tmpdir(), "desk-market-wait-"));
  try {
    const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/ibkr-market-wait-probe.ts"), root, mode], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(stderr);
    return JSON.parse(stdout);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("waiting publishes and refreshes a 90-second wanted marker, then removes it", async () => {
  const p = await probe("marker");
  expect(p.result).toEqual({ value: "done" });
  expect(p.markers).toHaveLength(2);
  expect(p.markers[0]).toMatchObject({ pid: p.pid, expiresAt: p.startedAt + 90_000 });
  expect(p.markers[1].nonce).toBe(p.markers[0].nonce);
  expect(p.markers[1].expiresAt).toBe(p.startedAt + 90_250);
  expect(p.wantedRemains).toBe(false);
});

test("marker cleanup preserves another waiter's nonce or pid and runs on errors", async () => {
  for (const mode of ["foreign-nonce", "foreign-pid"]) {
    const p = await probe(mode);
    expect(p.remaining).toEqual(p.foreign);
  }
  expect((await probe("error")).wantedRemains).toBe(false);
});

test("collector's wanted check ignores expired, dead-pid and malformed markers", async () => {
  const p = await probe("validation");
  expect(p).toEqual({ missing: false, live: true, expired: false, dead: false, invalidPid: false, invalidNonce: false, malformed: false });
});

test("quotes waits for the broker first and succeeds after the reader releases", async () => {
  const p = await probe("quote-release");
  expect(p.quote).toMatchObject({ symbol: "AAA", last: 100, source: "ibkr" });
  expect(p.waitedMs).toBe(1000);
  expect(p.sawWanted).toBe(true);
  expect(p.wantedRemains).toBe(false);
  expect(p.paid).toBe(0);
  expect(p.lockRemains).toBe(false);
});

test("quotes falls back after a bounded 20-second busy wait without touching the lease", async () => {
  const p = await probe("quote-held");
  expect(p.quote).toMatchObject({ last: 90, source: "marketdata", fallbackReason: "IBKR market reader busy" });
  expect(p.waitedMs).toBe(20_000);
  expect(p.sawWanted).toBe(true);
  expect(p.wantedRemains).toBe(false);
  expect(p.paid).toBe(1);
  expect(p.lockRemains).toBe(true);
});

test("non-busy broker failures keep immediate quote fallback and never publish a marker", async () => {
  const p = await probe("quote-denied");
  expect(p.quote.source).toBe("marketdata");
  expect(p.waitedMs).toBe(0);
  expect(p.sawWanted).toBe(false);
  expect(p.wantedRemains).toBe(false);
  expect(p.paid).toBe(1);
});

test("other quote readers retain immediate busy fallback without a wanted marker", async () => {
  const p = await probe("quote-immediate");
  expect(p.quote.source).toBe("marketdata");
  expect(p.waitedMs).toBe(0);
  expect(p.sawWanted).toBe(false);
  expect(p.wantedRemains).toBe(false);
  expect(p.lockRemains).toBe(true);
});

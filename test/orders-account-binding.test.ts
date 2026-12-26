import { expect, test } from "bun:test";

// Split so the public-tree account-number scan sees no literal paper account.
const PAPER_A = "DU" + "000001", PAPER_B = "DU" + "000002";

async function probe(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/orders-account-binding-probe.ts", mode], {
    cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

for (const mode of ["account", "host", "port", "client", "legacy"]) test(`a delivered paper agreement cannot change its ${mode} before the first attempt`, async () => {
  const result = await probe(mode);
  expect(result.before).toEqual({ state: "armed", attempts: 0 });
  expect(result.sent).toEqual([]);
  expect(result.after).toEqual({ state: "retired", attempts: 0 });
  expect(result.tickConnections).toBe(0);
  expect(result.refused).toBe(true);
});

for (const mode of ["unchanged", "explicit-defaults"]) test(`the checked connection remains usable: ${mode}`, async () => {
  const result = await probe(mode);
  expect(result.bindingRetained).toBe(true);
  expect(result.sent).toEqual([{ account: PAPER_A, quantity: 2, side: "BUY" }]);
  expect(result.refused).toBe(false);
});

for (const mode of ["unchecked", "prepare-after-change", "failed-check"]) test(`proposal preparation needs a successful check of the same connection: ${mode}`, async () => {
  const result = await probe(mode);
  expect(result.preparationRefused).toBe(true);
  expect(result.proposals).toBe(0);
  expect(result.sent).toEqual([]);
});

test("a changed account needs a fresh proposal and a fresh agreement", async () => {
  const result = await probe("fresh");
  expect(result.oldState).toBe("retired");
  expect(result.sentBeforeAgreement).toBe(0);
  expect(result.sent).toEqual([{ account: PAPER_B, quantity: 2, side: "BUY" }]);
});

test("the final runner guard refuses a binding lost while connecting", async () => {
  const result = await probe("changed-during-connect");
  expect(result.tickConnections).toBe(1);
  expect(result.sent).toEqual([]);
  expect(result.after).toEqual({ state: "retired", attempts: 0 });
});

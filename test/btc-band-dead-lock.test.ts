import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bandRunLock } from "../src/data/btc-band-state";

const fresh = () => mkdtempSync(join(tmpdir(), "desk-band-lock-"));
const deadOwner = "2147483647\n";

test("a proven-dead owner is replaced and the new live owner still excludes a second run", () => {
  const dir = fresh(), path = join(dir, "run.lock");
  writeFileSync(path, deadOwner, { mode: 0o600 });
  const release = bandRunLock(dir);
  try {
    expect(release.recoveredDeadLock).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
    expect(() => bandRunLock(dir)).toThrow("another run");
  } finally { release(); }
  expect(existsSync(path)).toBe(false);
  const next = bandRunLock(dir);
  expect(next.recoveredDeadLock).toBe(false);
  next();
});

test("live, malformed and unprovable owners retain their lock unchanged", () => {
  for (const owner of [`${process.pid}\n`, "", "unreadable owner\n", "0\n", "-1\n"]) {
    const dir = fresh(), path = join(dir, "run.lock"); writeFileSync(path, owner);
    expect(() => bandRunLock(dir)).toThrow("another run");
    expect(readFileSync(path, "utf8")).toBe(owner);
  }
  const dir = fresh(), path = join(dir, "run.lock"); writeFileSync(path, deadOwner);
  const probe = spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("permission denied"), { code: "EPERM" }); });
  try { expect(() => bandRunLock(dir)).toThrow("another run"); }
  finally { probe.mockRestore(); }
  expect(readFileSync(path, "utf8")).toBe(deadOwner);
});

test("two processes competing for a dead lock admit exactly one run", async () => {
  const dir = fresh(); writeFileSync(join(dir, "run.lock"), deadOwner);
  const children = [0, 1].map(() => Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/btc-band-lock-contender.ts"), dir],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  try {
    const outcomes = await Promise.all(children.map(async child => {
      const reader = child.stdout.getReader();
      const { value } = await reader.read(); reader.releaseLock();
      return new TextDecoder().decode(value).trim();
    }));
    expect(outcomes.toSorted()).toEqual(["acquired", "blocked"]);
  } finally {
    for (const child of children) child.stdin.end();
    await Promise.all(children.map(child => child.exited));
  }
});

test("taking over a dead lock leaves an unresolved notice record byte-for-byte unchanged", () => {
  const dir = fresh(), path = join(dir, "ledger.json");
  const ledger = JSON.stringify({ version: 1, entries: [{ fitSunday: "2026-10-25", delivery: "reserved", status: "pending" }] }) + "\n";
  writeFileSync(path, ledger); writeFileSync(join(dir, "run.lock"), deadOwner);
  const release = bandRunLock(dir);
  try { expect(readFileSync(path, "utf8")).toBe(ledger); }
  finally { release(); }
});

async function runCli(dir: string) {
  const child = Bun.spawn([process.execPath, "--preload", "./test/fixtures/btc-band-lock-status-preload.ts", "scripts/btc-band-rule.ts"], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_HTTP_STATE_DIR: join(dir, "http") },
  });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
}

test("without the installation's own steps the CLI stops, says which setting is missing and records the error", async () => {
  const dir = fresh(); mkdirSync(join(dir, "btc-band-rule")); mkdirSync(join(dir, "logs"));
  const [code, output, error] = await runCli(dir);
  expect(code).not.toBe(0);
  expect(output + error).toContain("btcBandRule.sales is missing");
  expect(JSON.parse(readFileSync(join(dir, "logs/btc-band-rule-status.json"), "utf8"))).toMatchObject({ status: "error", message: expect.stringContaining("btcBandRule.sales is missing") });
  expect(existsSync(join(dir, "btc-band-rule/run.lock"))).toBe(false);
});

test("the CLI saves dead-lock recovery in its status even if source evidence is unavailable", async () => {
  const dir = fresh(); mkdirSync(join(dir, "btc-band-rule")); mkdirSync(join(dir, "logs"));
  writeFileSync(join(dir, "btc-band-rule/run.lock"), deadOwner);
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ btcBandRule: { sales: [{ percentile: 75, fraction: .05 }] } }));
  const [code, output, error] = await runCli(dir);
  expect(code).toBe(0);
  expect(output + error).toContain("required UTC close is unavailable");
  const status = JSON.parse(readFileSync(join(dir, "logs/btc-band-rule-status.json"), "utf8"));
  expect(status.status).toBe("waiting");
  expect(status.message).toContain("Recovered a run lock whose owner was proven not running.");
  expect(existsSync(join(dir, "btc-band-rule/run.lock"))).toBe(false);
});

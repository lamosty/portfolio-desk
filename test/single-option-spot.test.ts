import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Every input is invented; each child has a synthetic HOME and refuses outside requests.
// Scratch is deliberately retained for the lead and the host's hourly tidy.
const root = mkdtempSync(join(tmpdir(), "money-regressions-"));
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", bookDir: join(root, "book"), marketdata: { dailyBudget: 0 } }));

async function probe(file: string, args: string[] = []) {
  const child = Bun.spawn([process.execPath, file, ...args], { cwd: join(import.meta.dir, ".."),
    env: { PATH: process.env.PATH!, HOME: root, TMPDIR: tmpdir(), DESK_ENV_FILE: join(root, "absent.env"), DESK_HTTP_STATE_DIR: root, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`Synthetic probe exited ${code}: ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

test("a selected single-option quote replaces the discovery-chain underlying price", async () => {
  const { result } = await probe("test/fixtures/bet-card-probe.ts", ["options-spot-moved"]);
  expect(result.status).toBe("computed");
  // The chosen fresh premium quote says $110, while discovery said $100.
  expect(result.currentPrice).toBe(110);
}, 30_000);

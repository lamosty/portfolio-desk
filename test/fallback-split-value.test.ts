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

test("fallback repricing across a 2-for-1 split does not halve portfolio value", async () => {
  const result = await probe("test/fixtures/review-money-split-probe.ts", [root]);
  // Either keep the pre-split 10 x $100 book, or reconcile to 20 x $50.
  expect(result.navBase).toBe(1000);
  expect(result.holdings[0].markAsOf).toBe("2026-11-19");
  expect(result.holdings[0].markNote).toContain("ratio unavailable");
}, 30_000);

test("a known split reconciles share count and cost before using the later close", async () => {
  const result = await probe("test/fixtures/review-money-split-probe.ts", [root, "known"]);
  expect(result.navBase).toBe(1000);
  expect(result.holdings[0]).toMatchObject({ quantity: 20, last: 50, markAsOf: "2026-11-20", unrealizedPct: 0 });
}, 30_000);

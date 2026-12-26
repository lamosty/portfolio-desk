import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function calculate(args: Record<string, unknown>, check: (result: any, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-strikes-"));
  const client = new Client({ name: "option-strikes-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/option-strikes-probe.ts", dir], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try {
    await client.connect(transport);
    check(await client.callTool({ name: "options_calc", arguments: { symbol: "AAA", strategy: "call_debit_spread", strike: 100, ...args } }), dir);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}

const rejected = [
  [{ width: 10, secondStrike: 110 }, "Error: Choose secondStrike or width, not both; no structure was priced."],
  [{ strike: 105 }, "Error: Requested call strike 105 is not available in the returned chain for AAA; no substitute was priced. Nearest listed strikes in this chain: 100, 110."],
  [{ strike: 105.5 }, "Error: Requested call strike 105.5 is not available in the returned chain for AAA; no substitute was priced. Nearest listed strikes in this chain: 100, 110."],
  [{ secondStrike: 115 }, "Error: Requested second call strike 115 is not available in the spread direction for AAA on 2026-10-30 in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: 110, 120."],
  [{ width: 5 }, "Error: Requested second call strike 105 is not available in the spread direction for AAA on 2026-10-30 in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: 110."],
  [{ secondStrike: 90 }, "Error: Requested second call strike 90 is not available in the spread direction for AAA on 2026-10-30 in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: 110."],
  [{ strategy: "put_credit_spread", secondStrike: 95 }, "Error: Requested second put strike 95 is not available in the spread direction for AAA on 2026-10-30 in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: 90."],
  [{ strategy: "put_credit_spread", width: 5 }, "Error: Requested second put strike 95 is not available in the spread direction for AAA on 2026-10-30 in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: 90."],
  [{ strategy: "put_credit_spread", secondStrike: 110 }, "Error: Requested second put strike 110 is not available in the spread direction for AAA on 2026-10-30 in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: 90."],
] as const;
for (const [args, error] of rejected) test(`refuses requested strikes before quoting: ${JSON.stringify(args)}`, async () => {
  await calculate(args, (result, dir) => {
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: error }]);
    expect(existsSync(join(dir, "quote-requested"))).toBe(false);
  });
  // Controls: refusing a missing exact contract must preserve valid and automatic selection.
  if ("strike" in args || "width" in args) await calculate("width" in args ? { width: 10 } : "strike" in args && args.strike === 105.5 ? {} : { secondStrike: 110 }, (result) => {
    expect(result.isError).toBeUndefined();
    const calc = JSON.parse(result.content[0].text);
    expect(calc.legs.map((leg: any) => leg.strike)).toEqual([100, 110]);
    expect(calc.maxLoss).toBe(400);
    expect(calc.maxProfit).toBe(600);
  });
});

test("activity rejects single-expiry filters before preview or fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-activity-filters-"));
  const client = new Client({ name: "activity-filters-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/option-strikes-probe.ts", dir], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
  try {
    await client.connect(transport);
    for (const fetch of [false, true]) for (const filters of [{ side: "put" }, { expiration: "2026-10-30" }, { dte: 30 }]) {
      const result = await client.callTool({ name: "option_chain", arguments: { symbols: ["AAA"], activity: true, fetch, ...filters } });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "Error: Activity uses both sides over expiryFrom/expiryTo; expiration, side and dte are not supported. Use expiryFrom/expiryTo for the activity window, or omit activity for a single-expiry chain." }]);
    }
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [strategy, secondStrike, maxLoss, maxProfit] of [
  ["call_debit_spread", 120, 400, 1600],
  ["call_credit_spread", 120, 1600, 400],
  ["put_debit_spread", 80, 400, 1600],
  ["put_credit_spread", 80, 1600, 400],
] as const) test(`${strategy} loss belongs to the exact second strike or width requested`, async () => {
  for (const request of [{ secondStrike }, { width: 20 }]) await calculate({ strategy, ...request }, (result) => {
    expect(result.isError).toBeUndefined();
    const calc = JSON.parse(result.content[0].text);
    expect(calc.legs.map((leg: any) => leg.strike)).toEqual([100, secondStrike]);
    expect(calc.maxLoss).toBe(maxLoss);
    expect(calc.maxProfit).toBe(maxProfit);
    expect(calc.forLogIdea.legs.map((leg: any) => leg.strike)).toEqual([100, secondStrike]);
  });
});

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { grade, summarize } from "../src/grade";
import type { Idea } from "../src/store";

for (const [strike, quality, basis] of [[100, "crossed", "mid"], [110, "stale", "mid"], [120, "mid-only", "mid"], [130, "mid-only", "model"], [140, "mid-only", "mid"], [150, "stale", "mid"]] as const) {
  test(`option price evidence survives MCP logging: strike ${strike}, ${quality}, ${basis}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-option-quality-"));
    const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/option-quality-probe.ts", dir], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
    const client = new Client({ name: "option-quality-test", version: "1" });
    try {
      await client.connect(transport);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return JSON.parse((result.content as { text: string }[])[0]!.text);
      };
      const calc = await call("options_calc", { symbol: "AAA", strategy: "long_call", strike });
      const current = strike === 140;
      if (!current) {
        expect(calc.status).toBe("unavailable");
        expect(calc.forLogIdea).toBeUndefined();
        expect(calc.capital).toBeUndefined();
        expect(calc.probProfitPct).toBeUndefined();
      } else {
        const evidence = calc.forLogIdea.legs[0];
        expect(evidence.priceQuality).toBe("mid-only");expect(evidence.priceBasis).toBe("mid");expect(evidence.price).toBe(4);
        await call("log_idea", { symbol: "AAA", action: "long_call", thesis: "Synthetic option quote evidence test.", ...calc.forLogIdea });
        const stored = JSON.parse(readFileSync(join(dir, "desk", "ideas.jsonl"), "utf8").trim());expect(stored.legs).toEqual(calc.forLogIdea.legs);
      }
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const [strike, secondStrike, invalid] of [[160, 165, true], [170, 175, true], [180, 185, false]] as const) {
  test(`credit spread structural quality survives logging and expiry grading: ${strike}/${secondStrike}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-option-structure-"));
    const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/option-quality-probe.ts", dir], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stderr: "pipe" });
    const client = new Client({ name: "option-structure-test", version: "1" });
    try {
      await client.connect(transport);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return JSON.parse((result.content as { text: string }[])[0]!.text);
      };
      const calc = await call("options_calc", { symbol: "AAA", strategy: "call_credit_spread", strike, secondStrike });
      if (invalid) {
        expect(calc.status).toBe("unavailable");expect(calc.forLogIdea).toBeUndefined();expect(calc.maxLoss).toBeUndefined();expect(calc.conservative).toBeUndefined();
      } else {
        expect(calc.maxLoss).toBe(350);expect(calc.forLogIdea.priceQuality).toBe("mid-only");expect(calc.conservative.executable).toBe(true);
        await call("log_idea", { symbol: "AAA", action: "call_credit_spread", thesis: "Synthetic spread price validity proof.", ...calc.forLogIdea });
        const stored: Idea = JSON.parse(readFileSync(join(dir, "desk", "ideas.jsonl"), "utf8").trim());expect(stored.legs).toEqual(calc.forLogIdea.legs);
        const graded=grade(stored,()=>[{date:"2026-09-29",close:100},{date:"2026-10-30",close:190}]);expect(graded.option?.returnOnRiskPct).toBe(-100);
      }
    } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}

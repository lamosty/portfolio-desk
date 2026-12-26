import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Clients can silently omit tools whose input schemas they cannot convert.
// Avoid oneOf and array-form tuple items so every registered tool remains available.
function shapes(schema: unknown, path = "$"): string[] {
  if (!schema || typeof schema !== "object") return [];
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "oneOf") found.push(`${path}.oneOf`);
    if ((key === "items" && Array.isArray(value)) || key === "prefixItems") found.push(`${path}.${key} (tuple)`);
    found.push(...shapes(value, `${path}.${key}`));
  }
  return found;
}

test("every tool's input schema avoids oneOf and tuple items, and bet_card still refuses a one-leg spread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-schemas-"));
  writeScoringConfig(join(dir, "desk"));
  mkdirSync(join(dir, "oml"), { recursive: true });
  writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH" }));
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "--silent", "src/server.ts"],
    cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, IBKR_TWS_PORT: "1", DESK_DATA_DIR: join(dir, "desk"), OML_DIR: join(dir, "oml") },
    stderr: "pipe",
  });
  const client = new Client({ name: "desk-test", version: "1.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    expect(tools.some(tool => tool.name === "bet_card")).toBe(true);
    expect(tools.flatMap(tool => shapes(tool.inputSchema).map(where => `${tool.name} ${where}`))).toEqual([]);
    const oneLeg = await client.callTool({ name: "bet_card", arguments: { symbol: "FICX", horizon: "2026-12-18", target: 60, exit: 40,
      position: { kind: "vertical_spread", expiration: "2026-12-18", contracts: 1, legs: [{ action: "buy", right: "call", strike: 50 }] } } });
    expect(oneLeg.isError).toBe(true);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

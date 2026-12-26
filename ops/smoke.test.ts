import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
async function fixture(live = false) {
  const dir = mkdtempSync(join(tmpdir(), "desk-smoke-test-"));
  const data = join(dir, live ? ".oml-desk" : "data");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(data, "logs"), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(data, "logs/marketdata.jsonl"), '{"consumed":8}\n');
  writeFileSync(join(dir, "src/server.ts"), `
    import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
    import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
    import * as z from "zod/v4";
    import { appendFileSync, writeFileSync } from "node:fs";
    const data = process.env.DESK_DATA_DIR;
    const server = new McpServer({ name: "smoke-fixture", version: "1" });
    const result = (name, value) => {
      appendFileSync(data + "/calls", name + "\\n");
      return { content: [{ type: "text", text: JSON.stringify(value) }] };
    };
    server.registerTool("whats_new", { inputSchema: { peek: z.boolean() } }, (a) => result("whats_new", { ownerContext: null, peek: a.peek, earnings: { unavailable: "PRIVATE ERROR" } }));
    server.registerTool("market", { inputSchema: {} }, () => {
      appendFileSync(data + "/logs/marketdata.jsonl", '{"reserved":1}\\n{"consumed":2}\\n{"consumed":null}\\n');
      return result("market", { rows: [{ missing: true }], errors: ["PRIVATE ERROR"], excludedStaleMembers: 3, note: "No contracts returned for that expiration/side." });
    });
    server.registerTool("account", { inputSchema: {} }, () => ({ ...result("account", "PRIVATE ERROR"), isError: true }));
    server.registerTool("write_note", { inputSchema: { body: z.string() } }, (a) => {
      writeFileSync(data + "/note", a.body);
      return result("write_note", {});
    });
    await server.connect(new StdioServerTransport());
  `);
  const child = Bun.spawn(["bash", join(root, "scripts/smoke.sh"), dir], {
    env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97" },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { dir, data, stdout, stderr, exit };
}

test("smoke calls each tool once, reports gaps and this run's credits, and continues after failure", async () => {
  const f = await fixture();
  try {
    expect(f.exit).toBe(1);
    expect(readFileSync(join(f.data, "calls"), "utf8")).toBe("whats_new\nmarket\naccount\nwrite_note\n");
    expect(readFileSync(join(f.data, "note"), "utf8")).toBe("Synthetic MCP smoke test only; this is not investment research.");
    expect(f.stdout.replace(/\d+\.\d{2}s/g, "TIME")).toBe(
      "whats_new: TIME OK; gaps: result.ownerContext: unavailable; result.earnings.unavailable: unavailable\n" +
      "market: TIME OK; gaps: result.rows[0]: missing; result.errors: 1 reported; result.excludedStaleMembers: 3; result.note: data unavailable\n" +
      "account: TIME FAIL; tool call failed (payload withheld)\n" +
      "write_note: TIME OK; gaps: none reported\n" +
      "summary: 3 OK, 0 skipped, 1 FAIL; TIME; MarketData credits used: 2 (+ 1 requests with unknown debit)\n",
    );
    expect(f.stdout + f.stderr).not.toContain("PRIVATE ERROR");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("smoke refuses the live data directory before starting the server", async () => {
  const f = await fixture(true);
  try {
    expect(f.exit).toBe(1);
    expect(f.stdout).toBe("");
    expect(f.stderr).toBe("smoke: refusing the live desk data directory; use a copy\n");
    expect(existsSync(join(f.data, "calls"))).toBe(false);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

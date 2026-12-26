import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Synthetic context through the public MCP tool; no broker/provider credentials or owner data.
async function withDesk(run: (client: Client, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "desk-owner-context-"));
  const client = new Client({ name: "owner-context-test", version: "1.0" });
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "--silent", "src/server.ts"],
    cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, IBKR_TWS_PORT: "1", DESK_IBKR_CLIENT_ID: "2", DESK_DATA_DIR: dir, OML_DIR: join(dir, "no-sources") },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    await run(client, dir);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function context(client: Client, peek: boolean, since?: string) {
  const result = await client.callTool({ name: "whats_new", arguments: { peek, ...(since ? { since } : {}) } });
  expect(result.isError).toBeFalsy();
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content.find((c) => c.type === "text")!.text!).ownerContext;
}

test("whats_new returns the whole private context in interactive and peek calls, regardless of since", async () => {
  await withDesk(async (client, dir) => {
    // Exceeds either note clipping limit; the owner context must still be byte-for-byte complete.
    const body = "# Synthetic owner\n\n" + "My horizon is long; these preferences are unconfirmed.\n".repeat(120) + "END\n";
    writeFileSync(join(dir, "owner.md"), body);
    expect(await context(client, false, "2099-01-01T00:00:00Z")).toBe(body);
    expect(await context(client, true)).toBe(body);
    writeFileSync(join(dir, "owner.md"), "# Updated context\nKeep my words.\n");
    expect(await context(client, true)).toBe("# Updated context\nKeep my words.\n");
  });
}, 30000);

test("whats_new explicitly returns null when private owner context is absent", async () => {
  await withDesk(async (client) => {
    expect(await context(client, true)).toBeNull();
    expect(await context(client, false)).toBeNull();
  });
}, 30000);

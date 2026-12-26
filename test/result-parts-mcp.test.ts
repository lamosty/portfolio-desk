import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("a Codex client reads a large result in parts that join to what other clients get whole", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-parts-"));
  mkdirSync(join(dir, "desk", "notes"), { recursive: true });
  mkdirSync(join(dir, "oml"), { recursive: true });
  const body = "A fictional research paragraph about Example Corp, with č, 株 and 🚀.\n".repeat(900);
  writeFileSync(join(dir, "desk", "notes", "2026-09-25-07-00--long-note.md"), `---\ntitle: Long fictional note\ncreatedAt: 2026-09-25T07:00:00Z\nsymbols: ["EXC"]\n---\n${body}`);
  const connect = async (name: string) => {
    const transport = new StdioClientTransport({
      command: "bun",
      args: ["run", "--silent", "src/server.ts"],
      cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, IBKR_TWS_PORT: "1", DESK_DATA_DIR: join(dir, "desk"), OML_DIR: join(dir, "oml") },
      stderr: "pipe",
    });
    const client = new Client({ name, version: "1.0" });
    await client.connect(transport);
    return client;
  };
  const text = (result: unknown) => {
    const r = result as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBeFalsy();
    return r.content[0]!.text;
  };
  const codex = await connect("codex-mcp-client");
  const other = await connect("desk-test");
  try {
    const whole = text(await other.callTool({ name: "read_notes", arguments: { detail: true } }));
    expect(Buffer.byteLength(whole)).toBeGreaterThan(32_000);
    expect(JSON.parse(whole)).toBeDefined();

    const first = text(await codex.callTool({ name: "read_notes", arguments: { detail: true } }));
    const [, count, id] = /^Part 1 of (\d+) of a result too large for one reply \(id (r\d+)\)/.exec(first)!;
    const parts = [first];
    for (let k = 2; k <= Number(count); k++) parts.push(text(await codex.callTool({ name: "result_part", arguments: { id, part: k } })));
    for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(32_000);
    expect(parts.map(part => part.slice(part.indexOf("\n") + 1)).join("")).toBe(whole);

    const missing = await codex.callTool({ name: "result_part", arguments: { id, part: Number(count) + 1 } });
    expect(missing.isError).toBe(true);
  } finally {
    await codex.close();
    await other.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

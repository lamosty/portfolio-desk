// Calls one desk tool from the shell and prints its answer, through the same MCP server every
// other job uses. It exists for engines that run in this folder without the desk's MCP server
// (a Neon schedule gets only the installation's own tools), so they read and write notes with
// the desk's own checks instead of a second code path.
// Usage: bun scripts/desk-call.ts <tool> ['<json arguments>']    bun scripts/desk-call.ts --list
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const usage = "Usage: bun scripts/desk-call.ts <tool> ['<json arguments>'] | --list";
const [tool, raw, extra] = process.argv.slice(2);
if (!tool || extra !== undefined) { console.error(usage); process.exit(2); }
let args: Record<string, unknown> = {};
if (raw !== undefined) {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { console.error(`The arguments must be one JSON object. ${usage}`); process.exit(2); }
  args = parsed as Record<string, unknown>;
}

const root = join(import.meta.dir, "..");
// The whole environment passes on, so DESK_DATA_DIR and the job's settings reach the server
// exactly as they would under .mcp.json; the SDK's default would keep only HOME and PATH.
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const client = new Client({ name: "desk-call", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", "--silent", join(root, "src/server.ts")], cwd: root, env, stderr: "inherit" }));
try {
  if (tool === "--list") {
    for (const t of (await client.listTools()).tools) console.log(t.name);
  } else {
    // The client's default 60-second limit is shorter than some reads: `market` waits for the
    // shared Yahoo gate and the Asia line alone may take two minutes.
    const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 600_000 });
    for (const c of r.content as { type: string; text?: string }[]) if (c.type === "text") console.log(c.text);
    if (r.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}

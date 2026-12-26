import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function desk(at: string, run: (client: Client, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "desk-mode-"));
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" }));
  const client = new Client({ name: "mode-test", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", cwd: join(import.meta.dir, ".."),
    args: ["-e", `import {setSystemTime} from "bun:test"; setSystemTime(new Date(${JSON.stringify(at)})); await import("./src/server.ts");`],
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "missing"), IBKR_TWS_PORT: "1" }, stderr: "pipe" });
  try { await client.connect(transport); await run(client, dir); }
  finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}
async function mode(client: Client, peek = true) {
  const r = await client.callTool({ name: "whats_new", arguments: { peek, since: "2099-01-01T00:00:00Z" } });
  expect(r.isError).toBeFalsy();
  return JSON.parse((r.content as { text: string }[])[0]!.text).ownerMode;
}
async function setMode(client: Client, title: string, body: string, source = "interactive") {
  const r = await client.callTool({ name: "write_note", arguments: { title, body, source, model: "Codex / test-model", job: "interactive", ideaIds: [] } });
  expect(r.isError).toBeFalsy();
}

test("owner mode defaults to normal without private files", async () => {
  await desk("2026-10-02T21:59:00Z", async client => {
    expect(await mode(client)).toEqual({ mode: "normal", until: null, timeZone: "Europe/Berlin", expired: null, note: null });
  });
}, 30000);

test("quiet remains valid through the owner's local day and retains their exact words", async () => {
  await desk("2026-10-02T21:59:00Z", async client => {
    await setMode(client, "Owner mode: quiet until 2026-10-02", "no messages today, please");
    const result = await mode(client, false);
    expect(result.mode).toBe("quiet"); expect(result.until).toBe("2026-10-02"); expect(result.expired).toBeNull();
    expect(result.note.title).toBe("Owner mode: quiet until 2026-10-02");
    expect(result.note.body).toBe("no messages today, please");
  });
}, 30000);

test("expiry follows Berlin midnight rather than UTC and acknowledgement stops the repeated notice", async () => {
  await desk("2026-10-02T22:01:00Z", async (client, dir) => {
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes", "quiet.md"), '---\ntitle: "Owner mode: quiet until 2026-10-02"\ncreatedAt: 2026-10-02T10:00:00.000Z\nsource: interactive\n---\nquiet today\n');
    const expired = await mode(client);
    expect(expired.mode).toBe("normal"); expect(expired.until).toBeNull();
    expect(expired.expired).toEqual({ mode: "quiet", until: "2026-10-02" });
    await setMode(client, "Owner mode: normal until 2026-10-03", "Your quiet day ended; normal resumed.", "background");
    expect((await mode(client)).mode).toBe("normal");
    expect((await mode(client)).expired).toBeNull();
  });
}, 30000);

test("active week remains visible outside the session's recent-note window", async () => {
  await desk("2026-10-02T12:00:00Z", async client => {
    await setMode(client, "Owner mode: active until 2026-10-04", "I'm trading this week");
    const result = await mode(client);
    expect(result.mode).toBe("active"); expect(result.until).toBe("2026-10-04"); expect(result.expired).toBeNull();
    expect(result.note.body).toBe("I'm trading this week");
    expect(result.note.createdAt).toBe("2026-10-02T12:00:00.000Z");
  });
}, 30000);

test("latest recorded decision wins by creation time rather than alphabetical filename", async () => {
  await desk("2026-10-02T12:00:00Z", async (client, dir) => {
    mkdirSync(join(dir, "notes"), { recursive: true });
    // File order disagrees with creation order: an owner changed their mind in the same minute.
    writeFileSync(join(dir, "notes", "z-quiet.md"), '---\ntitle: "Owner mode: quiet until 2026-10-02"\ncreatedAt: 2026-10-02T11:00:00.000Z\nsource: interactive\n---\nquiet today\n');
    writeFileSync(join(dir, "notes", "a-active.md"), '---\ntitle: "Owner mode: active until 2026-10-02"\ncreatedAt: 2026-10-02T11:00:30.000Z\nsource: interactive\n---\nActually I am trading today\n');
    const result = await mode(client);
    expect(result.mode).toBe("active"); expect(result.until).toBe("2026-10-02");
    expect(result.note.file).toBe("a-active.md"); expect(result.note.body).toBe("Actually I am trading today");
  });
}, 30000);

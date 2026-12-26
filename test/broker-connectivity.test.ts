import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function probe(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "desk-broker-connectivity-"));
  const client = new Client({ name: "broker-connectivity", version: "1" });
  await client.connect(new StdioClientTransport({ command: "bun", args: ["test/fixtures/broker-connectivity-probe.ts", dir, mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
  try {
    const start = performance.now();
    const r = await client.callTool({ name: "account", arguments: {} });
    expect(r.isError).toBeFalsy();
    return { elapsedMs: performance.now() - start, result: JSON.parse((r.content as { text: string }[])[0]!.text), stats: JSON.parse(readFileSync(join(dir, "broker-stats.json"), "utf8")) };
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}
for (const mode of ["complete", "hang", "restore-one", "restore-farms", "restore-2104", "restore-2106", "restore-2158"]) test(`public account rejects a completed cached download from a disconnected gateway (${mode})`, async () => {
  const { result, elapsedMs, stats } = await probe(mode);
  expect(result.source).toBe("flex_eod");
  expect(result.note).toBe("IBKR live unavailable (IBKR connection unavailable: IB Gateway is running but not connected to the broker; reconnect it or sign in again.); using the end-of-day Flex statement. Today's trades are not included. This is expected while the same broker username is logged in elsewhere; it is not a desk fault.");
  expect(result.holdings.map((h: any) => h.symbol)).toEqual(["FALLBACK"]);
  expect(stats).toEqual({ downloads: 1, executions: 1 });
  expect(elapsedMs).toBeLessThan(1500);
});
for (const mode of ["restore-1101", "restore-1102"]) test(`public account accepts a complete broker read after connectivity is restored (${mode})`, async () => {
  const { result, stats } = await probe(mode);
  expect(result.source).toBe("ibkr_live");
  expect(result.note).toBeUndefined();
  expect(result.holdings.map((h: any) => h.symbol)).toEqual(["FRESH"]);
  expect(stats).toEqual({ downloads: 2, executions: 2 });
});
for (const mode of ["standalone-1101", "standalone-1102"]) test(`public account repeats both requests after a restoration during executions without a preceding outage (${mode})`, async () => {
  const { result, stats } = await probe(mode);
  expect(result.source).toBe("ibkr_live");
  expect(result.note).toBeUndefined();
  expect(result.holdings.map((h: any) => h.symbol)).toEqual(["FRESH"]);
  expect(stats).toEqual({ downloads: 2, executions: 2 });
});

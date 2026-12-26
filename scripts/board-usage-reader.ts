#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { projectBoardQuota } from "../src/board-allowance";
import { checkNewerAstraEvidence } from "../src/board-native-evidence";

/** Explicit installation references only. A direct list(hosts) call reads existing
 * Board cache once. tools/list, models, usage and limits are deliberately absent. */
export async function readExistingBoard(args: string[]) {
  if (args.length !== 5 || args.some(a => !a || /[\0\r\n]/.test(a))) throw new Error("Expected five explicit installation references.");
  const [entry, url, key, host, mappingFile] = args as [string, string, string, string, string];
  const parsedUrl = new URL(url);
  if (!["https:", "http:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) throw new Error("Invalid installation URL.");
  let mapping: unknown;
  try { mapping = JSON.parse(readFileSync(mappingFile, "utf8")); } catch { /* Preserve independently usable Claude evidence. */ }
  const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), "12s", process.execPath, entry, "--url", url, "--key-file", key, "--grant", "tools", "--host", host], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list", arguments: { host, include: ["hosts"] } } }) + "\n");
  child.stdin.end();
  try {
    const stream = child.stdout.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) { const { done, value } = await stream.read(); if (done) break; size += value.length; if (size > 2_000_000) throw new Error(); chunks.push(value); }
    } finally { await stream.cancel().catch(() => {}); }
    if (await child.exited !== 0) throw new Error();
    const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
    if (lines.length !== 1) throw new Error();
    const response = JSON.parse(lines[0]!);
    if (response.jsonrpc !== "2.0" || response.id !== 1 || response.error || response.result?.isError) throw new Error();
    const result = response.result;
    let board = result?.structuredContent;
    if (!board) {
      if (!Array.isArray(result?.content) || result.content.length !== 1 || result.content[0]?.type !== "text") throw new Error();
      board = JSON.parse(result.content[0].text);
    }
    const projection = projectBoardQuota(board, host, mapping);
    const native = mapping && typeof mapping === "object" ? checkNewerAstraEvidence(mapping as any) : { status: "unknown" };
    if (native.status !== "consistent") projection.astra = { status: "unknown", reason: "applicability_unproved" };
    return projection;
  } catch { child.kill("SIGTERM"); await child.exited; throw new Error("Board cache reader failed."); }
}
if (import.meta.main) {
  try { console.log(JSON.stringify(await readExistingBoard(process.argv.slice(2)))); }
  catch { console.log(JSON.stringify({ source: "board-quota-v1", claude: { status: "unknown", reason: "reader_failed" }, astra: { status: "unknown", reason: "reader_failed" } })); process.exitCode = 1; }
}

#!/usr/bin/env bun
import { notifyJobLead, watchTriageLink } from "../src/level-notify";
import { config } from "../src/config";

// Private watches persist their attempt before invoking this finite adapter.
// Its only transport is the installed Coplora client, never Telegram or a retry.
if (import.meta.main) {
  try {
    const reader = Bun.stdin.stream().getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.length; if (size > 3500) throw new Error();
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const state = await notifyJobLead(process.argv[2] ?? watchTriageLink(config()), Buffer.concat(chunks).toString("utf8"), AbortSignal.timeout(15000));
    console.log(JSON.stringify({ state }));
  } catch {
    // The completed attempt remains uncertain and is not repeated automatically.
    console.log(JSON.stringify({ state: "uncertain" }));
  }
}

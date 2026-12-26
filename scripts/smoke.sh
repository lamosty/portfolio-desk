#!/usr/bin/env bash
# Usage: DESK_DATA_DIR=<copy> DESK_IBKR_CLIENT_ID=<own id> scripts/smoke.sh [checkout]
set -euo pipefail
checkout="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
checkout="$(cd "$checkout" && pwd)"
if (( $# )); then shift; fi
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
exec bun run --silent - "$checkout" "$@" <<'JS'
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [checkout = process.cwd(), ...extra] = process.argv.slice(2);
const calls = {
  whats_new: { peek: true }, account: {}, market: {}, macro: {},
  insiders: { symbol: "PEP", days: 7 }, sectors: { limit: 3 },
  symbol: { symbol: "PEP", withOptions: false },
  scan: { preset: "leaders_pullback", limit: 3 },
  event_study: { preset: "relative_regime", rspMaxRelativePct: -4, spyHighWithinPct: 3 }, quotes: { symbols: ["PEP"] },
  option_chain: { symbol: "PEP", side: "put", dte: 30 },
  options_calc: { symbol: "PEP", strategy: "short_put", targetDelta: 0.25, dte: 30, contracts: 1 },
  earnings: { symbol: "PEP" },
  log_idea: { symbol: "PEP", action: "hold", sizePctNav: 0, horizonDays: 1, origin: "smoke", source: "background", model: "MCP smoke / no LLM", thesis: "Synthetic MCP smoke test only; this is not a trade recommendation." },
  scoreboard: { origin: "smoke", limit: 1 },
  write_note: { title: "Smoke test", body: "Synthetic MCP smoke test only; this is not investment research.", source: "background" },
  news: { symbols: [], limit: 1 },
  read_notes: { query: "Smoke test", limit: 1 },
  ladder: {}, sentiment: {}, theme_strength: { limit: 3 }, read_newsletters: { limit: 1 }, read_voices: {}, read_x_feed: { limit: 1 },
  whole_field_ranking: { limit: 3 }, quality_screen: { limit: 3 }, price_watch: { limit: 3 }, chart: { symbol: "SPY" }, floor_map: { symbols: ["SPY"] },
  forced_flow: { days: 30 },
};
const skipped = {
  result_part: "needs the id of an earlier result that was too large for one reply",
  read_x_image: "needs an image saved from a collected X post",
  read_reddit: "Reddit reading is turned off and always answers so",
  log_voice_claims: "it writes claims for a saved voice source",
  confirm_earnings: "it writes an earnings record",
  log_post: "it writes a pasted-post record",
  bet_card: "it archives a card and needs a paid option-data key",
  wild_list: "it saves a list and needs a paid option-data key",
};

// Report the tools' explicit coverage markers, without echoing private payloads or errors.
function gaps(value, path = "result", found = []) {
  if (Array.isArray(value)) value.forEach((v, i) => gaps(v, `${path}[${i}]`, found));
  else if (value && typeof value === "object") for (const [key, v] of Object.entries(value)) {
    const at = `${path}.${key}`;
    if (key === "missing" && v === true) found.push(`${path}: missing`);
    else if (key === "unavailable" && v) found.push(`${at}: unavailable`);
    else if (["error", "warning", "ungraded"].includes(key) && v) found.push(`${at}: reported${typeof v === "number" ? ` (${v})` : ""}`);
    else if (key === "excludedStaleMembers" && v) found.push(`${at}: ${v}`);
    else if (key === "ownerContext" && v === null) found.push(`${at}: unavailable`);
    else if (key === "note" && typeof v === "string") {
      if (/accounts visible/i.test(v)) found.push(`${at}: only one of the visible accounts covered`);
      if (/IBKR live unavailable/i.test(v)) found.push(`${at}: live account unavailable; using Flex EOD`);
      if (/not included/i.test(v)) found.push(`${at}: some data not included`);
      if (/not here/i.test(v)) found.push(`${at}: market-implied Fed path not covered`);
      if (/newest \d+/i.test(v)) found.push(`${at}: filings capped at newest 40`);
      if (/no (SEC registration|option data|contracts|.*bar|quote)/i.test(v)) found.push(`${at}: data unavailable`);
    }
    else if (key === "errors" && Array.isArray(v) && v.length) found.push(`${at}: ${v.length} reported`);
    else if (v === "unavailable" || (key === "technicals" && typeof v === "string") || (key === "entry" && typeof v === "string" && /no local bars/i.test(v))) found.push(`${at}: unavailable`);
    else gaps(v, at, found);
  }
  return found;
}

try {
  if (extra.length) throw new Error("usage: scripts/smoke.sh [checkout]");
  if (!process.env.DESK_DATA_DIR || !/^[1-9]\d*$/.test(process.env.DESK_IBKR_CLIENT_ID ?? "")) throw new Error("set DESK_DATA_DIR to a copy and DESK_IBKR_CLIENT_ID to your own client id");
  const data = realpathSync(process.env.DESK_DATA_DIR);
  const livePath = join(homedir(), ".oml-desk");
  let live = livePath;
  try { live = realpathSync(livePath); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if ([livePath, live].some((p) => data === p || data.startsWith(p + sep))) throw new Error("refusing the live desk data directory; use a copy");
  const ledger = join(data, "logs/marketdata.jsonl");
  const readLedger = () => { try { return readFileSync(ledger, "utf8"); } catch (e) { if (e.code === "ENOENT") return ""; throw e; } };
  const before = readLedger();
  const client = new Client({ name: "desk-smoke", version: "1.0" });
  const transport = new StdioClientTransport({
    command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: resolve(checkout),
    env: { ...process.env, DESK_DATA_DIR: data }, stderr: "pipe",
  });
  let ok = 0, failed = 0, skips = 0;
  const started = performance.now();
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const tool of tools) {
      if (Object.hasOwn(skipped, tool.name)) { console.log(`${tool.name}: skipped; ${skipped[tool.name]}`); skips++; continue; }
      const began = performance.now();
      let detail;
      try {
        if (!Object.hasOwn(calls, tool.name)) throw new Error("no smoke arguments for this tool");
        const result = await client.callTool({ name: tool.name, arguments: calls[tool.name] }, undefined, { timeout: 120_000 });
        if (result.isError) throw new Error("tool returned an error (payload withheld)");
        const data = result.structuredContent ?? JSON.parse(result.content.find((c) => c.type === "text").text);
        if (tool.name === "quotes" && data.quotes?.[0]?.last > 0) calls.log_idea.price = data.quotes[0].last;
        const coverage = gaps(data);
        detail = `OK; gaps: ${coverage.length ? coverage.join("; ") : "none reported"}`;
        ok++;
      } catch (e) {
        detail = `FAIL; ${e.message === "no smoke arguments for this tool" ? e.message : "tool call failed (payload withheld)"}`;
        failed++;
      }
      console.log(`${tool.name}: ${((performance.now() - began) / 1000).toFixed(2)}s ${detail}`);
    }
  } finally {
    await client.close();
    const after = readLedger();
    if (!after.startsWith(before)) throw new Error("credit ledger changed unexpectedly");
    const rows = after.slice(before.length).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => !r.reserved);
    const credits = rows.reduce((sum, r) => sum + (r.consumed ?? 0), 0);
    const unknown = rows.filter((r) => r.consumed == null).length;
    console.log(`summary: ${ok} OK, ${skips} skipped, ${failed} FAIL; ${((performance.now() - started) / 1000).toFixed(2)}s; MarketData credits used: ${credits}${unknown ? ` (+ ${unknown} requests with unknown debit)` : ""}`);
  }
  if (failed) process.exitCode = 1;
} catch (e) {
  const safe = ["usage: scripts/smoke.sh [checkout]", "set DESK_DATA_DIR to a copy and DESK_IBKR_CLIENT_ID to your own client id", "refusing the live desk data directory; use a copy", "credit ledger changed unexpectedly"];
  console.error(`smoke: ${safe.includes(e.message) ? e.message : "unable to run; check checkout and copied data (details withheld)"}`);
  process.exitCode = 1;
}
JS

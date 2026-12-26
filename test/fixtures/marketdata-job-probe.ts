// Preload for a real stdio MCP runner, with synthetic provider responses only.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { withPoliteHttp } from "../../src/data/polite-http";
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://api.marketdata.app") throw new Error("Synthetic fixture refuses other providers.");
  appendFileSync(process.env.MONITOR_CALLS_FILE!, "call\n");
  await Bun.sleep(40);
  if (url.pathname.includes("FAILED")) throw new Error("Synthetic wire failure.");
  const consumed = url.pathname.includes("ZERO") ? 0 : 3;
  return Response.json({ s: "ok", symbol: [url.pathname.split("/").filter(Boolean).at(-1)], last: [10], updated: [Math.floor(Date.now() / 1000)] }, { headers: {
    "x-api-ratelimit-consumed": String(consumed), "x-api-ratelimit-remaining": "9000",
    "x-api-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
  } });
}) as typeof fetch;

let clock = Date.now();
// Each child retains the real shared credit ledger, but its synthetic transport
// must not wait on another child's independently advanced fixture clock.
const pacing = { stateDir: join(process.env.HOME!, "fixture-http", String(process.pid)), now: () => clock, sleep: async (ms: number) => { clock += ms; } };
const start = StdioServerTransport.prototype.start;
StdioServerTransport.prototype.start = async function () {
  // Bun's stdin callbacks do not inherit the preload's async context. Scope each
  // MCP message explicitly so nested provider requests receive the fixture policy.
  const receive = this.onmessage;
  this.onmessage = (...args) => withPoliteHttp(pacing, () => receive?.(...args));
  return start.call(this);
};

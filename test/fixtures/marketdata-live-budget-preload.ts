// Real stdio server preload: no credential sources and no network access. A
// non-credential placeholder reaches the real budget checks, where the seeded
// cap or fixed provider reserve must refuse before reservation or acquisition.
import { mock } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
const actual = await import("../../src/config");
const realCredentials = !!process.env.MARKETDATA_API_TOKEN;
if(realCredentials)throw new Error("Isolated live-budget proof must not receive credentials.");
mock.module("../../src/config", () => ({ ...actual, secret: (name:string) => name==="MARKETDATA_API_TOKEN"?"synthetic-non-credential":undefined }));
const blocked = (kind:string):never => {
  appendFileSync(process.env.LIVE_BUDGET_ATTEMPTS!, kind + "\n");
  throw new Error("Isolated live-budget proof refuses network access.");
};
globalThis.fetch = (async (_input:RequestInfo|URL):Promise<Response> => blocked("fetch")) as typeof fetch;
Socket.prototype.connect = function(this:Socket,..._args:unknown[]):Socket { return blocked("socket"); };
writeFileSync(process.env.LIVE_BUDGET_IDENTITY!,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),realCredentials}));

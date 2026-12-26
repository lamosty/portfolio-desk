import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = JSON.parse(readFileSync(join(dir, "control.json"), "utf8")).source ?? join(dir, "source");
process.env.FLEX_TOKEN = "synthetic"; process.env.FLEX_QUERY_ID = "111"; process.env.FLEX_TRADES_QUERY_ID = "222";
const NativeDate = Date, now = () => NativeDate.parse(JSON.parse(readFileSync(join(dir, "control.json"), "utf8")).now);
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now()]), get: (target, key) => key === "now" ? now : Reflect.get(target, key) });
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { throw Error("Synthetic broker unavailable"); } }));
const original = await import("node:child_process"), spawn = original.spawn;
mock.module("node:child_process", () => ({ ...original, spawn: ((command: string, args: string[], options: any) => {
  const index = args.indexOf(process.execPath);
  const workerArgs = [...args]; workerArgs.splice(index + 1, 0, "--preload", join(import.meta.dir, "flex-refresh-worker-mocks.ts"));
  return spawn(command, workerArgs, options);
}) as typeof spawn }));
globalThis.fetch = (async () => { throw Error("Account call must never wait for provider requests"); }) as unknown as typeof fetch;
await import("../../src/server");

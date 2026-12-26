import { mock } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const root = process.argv[2]!;
export const mode = process.argv[3]!;
mkdirSync(root, { recursive: true });
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "sources");
process.env.DESK_ENV_FILE = join(root, "absent.env");
globalThis.fetch = Object.assign(async () => { throw new Error("Freshness fixture forbids every network request"); }, { preconnect: () => {} });
const now = Date.parse("2026-12-10T18:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
});
mock.module("../../src/config", () => ({
  config: () => ({ dataDir: root, omlDir: join(root, "sources"), benchmark: "SPY", timeZone: "Europe/Berlin", ibkr: { account: "SYNTHETIC", timeoutMs: 200 } }),
  secret: () => undefined,
  ownTerms: () => false,
  deskTimeZone: () => "Europe/Berlin",
}));

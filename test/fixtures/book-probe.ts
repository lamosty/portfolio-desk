// Isolated stdio MCP only. The caller supplies synthetic private files before any config read.
import { mock } from "bun:test";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("Synthetic data directory required.");
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "absent-source");
const cfg = await import("../../src/config");
mock.module("../../src/config", () => ({ ...cfg, secret: () => undefined }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { throw new Error("Synthetic account boundary unavailable"); } }));
const md = await import("../../src/data/marketdata");
mock.module("../../src/data/marketdata", () => ({ ...md, earnings: async () => [] }));
globalThis.fetch = (async () => { throw new Error("Synthetic Book probe forbids provider calls"); }) as unknown as typeof fetch;
await import("../../src/server");

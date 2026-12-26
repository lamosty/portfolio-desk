import { mock } from "bun:test";
import { resolve } from "node:path";
mock.module("../../src/config", () => ({ ROOT: resolve(import.meta.dir, "../.."), config: () => ({ dataDir: "/synthetic/unused", ibkr: {} }), secret: () => undefined, ownTerms: () => false, privateEnvFiles: () => [], deskTimeZone: () => "UTC" }));
mock.module("../../src/data/x-feed", () => ({ collectX: async (options: any) => {
  if (process.env.X_TEST_STATUS?.startsWith("diagnostic")) {
    const bearer = "synthetic-injected-bearer/token", error = new Error(`Cannot replay ${bearer} ${encodeURIComponent(bearer)} ${process.env.X_TEST_SECRET}`);
    error.stack = "Error: hidden\n at apply (/private/install/src/data/x-feed.ts:99:7)\n at collectX (/private/install/src/data/x-feed.ts:315:5)";
    options.onError(process.env.X_TEST_STATUS === "diagnostic-cause" ? new Error("Wrapped collection failure", { cause: error }) : error, { stage: "replay", recordSequence: 241 }, bearer);
    return { status: "unavailable", requests: 0, collected: 0 };
  }
  return { status: process.env.X_TEST_STATUS, requests: 0, collected: 0,
    ...(process.env.X_TEST_TIMEOUT_RECOVERY ? { automaticallyAcknowledgedTimeoutRequests: 2, automaticallyAcknowledgedTimeoutUnits: 4000 } : {}) };
} }));
globalThis.fetch = (() => { throw new Error("Provider calls forbidden in the scheduled CLI fixture."); }) as unknown as typeof fetch;

// A short-lived stdio protocol test. No listening application server or live data.
export {};
globalThis.fetch = (async () => { throw new Error("Whole-field cached tool must not fetch"); }) as unknown as typeof fetch;
await import("../../src/server");

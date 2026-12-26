// Disabled-reader smoke server: every provider request is a test failure.
export {};
const forbidden = () => { throw new Error("Disabled reader attempted a provider request"); };
globalThis.fetch = Object.assign(async () => forbidden(), { preconnect: forbidden });
await import("../../src/server");

const refuse = () => { throw new Error("Stored newsletter reads must not fetch."); };
globalThis.fetch = Object.assign(async () => refuse(), { preconnect: refuse });
await import("../../src/server");
export {};

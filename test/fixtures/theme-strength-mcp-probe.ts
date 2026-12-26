// Isolated stdio transport only, with the caller's synthetic data directory.
export {};
const NativeDate = Date, now = Date.parse("2026-12-03T12:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
globalThis.fetch = (async () => { throw new Error("Theme strength must not fetch"); }) as unknown as typeof fetch;
await import("../../src/server");

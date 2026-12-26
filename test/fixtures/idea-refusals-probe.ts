import { spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
const NativeDate = Date, now = NativeDate.parse("2027-03-01T01:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
globalThis.fetch = (async () => { throw new Error("Synthetic network forbidden"); }) as unknown as typeof fetch;
const marketdata = await import("../../src/data/marketdata");
let requests = 0;
spyOn(marketdata, "earnings").mockImplementation(async () => {
  writeFileSync(join(dir, "requests.json"), JSON.stringify(++requests));
  const calendar = JSON.parse(readFileSync(join(dir, "calendar.json"), "utf8"));
  if (calendar.error) throw new Error("Synthetic earnings fetch error");
  return calendar.rows;
});
await import("../../src/server");

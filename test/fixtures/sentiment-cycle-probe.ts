import { sentiment } from "../../src/tools";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { config } from "../../src/config";
// The parent supplies an isolated synthetic data directory; never run as a live probe.
if (!process.env.DESK_SENTIMENT_SYNTHETIC_PROBE) throw new Error("Synthetic fixture only.");
if (process.env.DESK_SENTIMENT_SYNTHETIC_NOW) {
  const now = Date.parse(process.env.DESK_SENTIMENT_SYNTHETIC_NOW), NativeDate = Date;
  globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
}
const root = config().dataDir;
const fingerprint = () => JSON.stringify(readdirSync(root, { recursive: true }).sort().map(f => [f, statSync(join(root, String(f))).isFile() ? createHash("sha256").update(readFileSync(join(root, String(f)))).digest("hex") : null]));
const before = fingerprint();
globalThis.fetch = (() => { throw new Error("No network from sentiment tool"); }) as unknown as typeof fetch;
const result = await sentiment();
const output = process.argv[2] === "views" ? { summary: result, records: await sentiment({ view: "records" }), sectors: await sentiment({ view: "sectors" }) } : result;
if (fingerprint() !== before) throw new Error("Sentiment wrote files");
console.log(JSON.stringify(output));

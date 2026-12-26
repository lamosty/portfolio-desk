import { appendFileSync } from "node:fs";
import { join } from "node:path";
// Test-only network tripwire: cached event studies must not refresh even expired data.
globalThis.fetch = (async () => {
  appendFileSync(join(process.env.DESK_DATA_DIR!, "network-attempts.txt"), "attempt\n");
  throw new Error("Synthetic event-study fixture forbids provider network");
}) as unknown as typeof fetch;

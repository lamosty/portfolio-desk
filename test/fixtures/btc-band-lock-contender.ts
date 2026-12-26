import { bandRunLock } from "../../src/data/btc-band-state";

let unlock: (() => void) | undefined;
try {
  unlock = bandRunLock(process.argv[2]!);
  console.log("acquired");
  await Bun.stdin.text();
} catch {
  console.log("blocked");
} finally { unlock?.(); }

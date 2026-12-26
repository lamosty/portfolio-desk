import { politeExitCode } from "../src/data/polite-http";
import { fetchFlex } from "../src/data/flex";

const kind = process.argv[2] ?? "all";
if (!["account", "trades", "all"].includes(kind) || process.argv.length > 3) {
  console.error("usage: bun scripts/fetch-flex.ts [account|trades|all]");
  process.exit(1);
}
let failed = false;
for (const target of kind === "all" ? ["account", "trades"] as const : [kind as "account" | "trades"]) {
  try { console.log(JSON.stringify(await fetchFlex(target))); }
  catch (e) { failed = true; console.error((e as Error).message); }
}
if (failed) process.exit(politeExitCode());

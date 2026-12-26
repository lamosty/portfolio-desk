import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Explicit generous private budgets for mocked-provider fixtures. The real
 * guard still runs; no token pattern, test environment or runtime bypass exists. */
export function mkdtempXBudget(prefix: string) {
  const root=mkdtempSync(prefix), dir=join(root,"x-feed/private"); mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,"budget.json"),JSON.stringify({cycleStartDay:1,capUsd:1000000,consoleSpendUsd:0,prepaidBalanceUsd:1000000,autoRecharge:false,asOf:"2000-01-01T00:00:00Z",archiveAllowanceUsd:1000000}),{mode:0o600});
  return root;
}

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OwnTermsKey } from "../../src/config";

// Only for synthetic data and fake transports, including child processes with their own data roots.
export const ownTermsSources: OwnTermsKey[] = ["global-x", "project-eleven", "yahoo"];

export function writeSourceConfig(dir: string) {
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ownTermsSources }));
}

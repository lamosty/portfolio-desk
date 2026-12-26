// Builds the demo folder in a child process. generateDemoData refuses a process whose config is
// already loaded for another folder, and Bun runs every test file in one process, so a test that
// generates after anything else has read config uses this instead.
import { resolve, join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");

export function generateDemoDataInChild(directory: string, now: Date): string {
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  for (const key of ["DESK_DATA_DIR", "OML_DIR", "DESK_IBKR_CLIENT_ID"]) delete env[key];
  const proc = Bun.spawnSync([process.execPath, "-e", `
    const { generateDemoData } = await import("./scripts/demo-data");
    generateDemoData(${JSON.stringify(directory)}, new Date(${JSON.stringify(now.toISOString())}));
  `], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`Demo data child failed: ${proc.stderr.toString()}`);
  return resolve(directory);
}

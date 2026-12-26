import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { type FlowLogRow, type FlowSweep } from "../calc/flow";

const dir = () => join(config().dataDir, "flow");
export function appendFlow(row: FlowLogRow) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new Error("Invalid flow date.");
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  appendFileSync(join(dir(), `${row.date}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
}
export function readFlowRows(date?: string): FlowLogRow[] {
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid flow date.");
  if (!existsSync(dir())) return [];
  const files = readdirSync(dir()).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && (!date || f === `${date}.jsonl`)).sort();
  return files.flatMap(file => readFileSync(join(dir(), file), "utf8").split("\n").filter(Boolean).map(line => {
    const row = JSON.parse(line) as FlowLogRow;
    if (row.ruleVersion !== 1 || !["sweep", "skip", "run", "end", "error"].includes(row.type) || row.date !== file.slice(0, 10)) throw new Error("Invalid flow record; saved evidence retained.");
    return row;
  }));
}
/** Date of the newest collector file, whatever it holds (sweeps, skips or an error). */
export function latestFlowDate(): string | undefined {
  if (!existsSync(dir())) return undefined;
  return readdirSync(dir()).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().at(-1)?.slice(0, 10);
}
export function flowSweeps(date?: string): FlowSweep[] {
  return readFlowRows(date).filter((row): row is FlowSweep => row.type === "sweep");
}

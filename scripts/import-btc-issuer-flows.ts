import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { importIssuerInputs, issuerFlowFile, issuerFlowsCsv, parseIssuerCsv, readIssuerInputs } from "../src/data/btc-issuer-flows";

/** An explicit local path only. This command never loads config or contacts a data provider. */
export function importBtcIssuerFile(args: string[], root = process.env.DESK_DATA_DIR) {
  if (![2, 4].includes(args.length) || args[0] !== "--file" || !args[1] || !root || args.length === 4 && (args[2] !== "--output" || !args[3]))
    throw new Error("Usage: DESK_DATA_DIR=/path/to/data bun scripts/import-btc-issuer-flows.ts --file /path/to/observations.json [--output /path/to/estimated-flows.csv]");
  const source = resolve(args[1]), target = resolve(root);
  if (source === issuerFlowFile(target)) throw new Error("Use a separate input file, not the stored observations.");
  const output = args[3] ? resolve(args[3]) : undefined;
  if (output && (output === source || output === issuerFlowFile(target))) throw new Error("Use a separate output file.");
  if (output && existsSync(output)) throw new Error("Output already exists.");
  const text = readFileSync(source, "utf8");
  const result = importIssuerInputs(target, source.endsWith(".csv") ? parseIssuerCsv(text) : JSON.parse(text));
  if (output) writeFileSync(output, issuerFlowsCsv(readIssuerInputs(target)!), { mode: 0o600, flag: "wx" });
  return { ...result, file: issuerFlowFile(target) };
}
if (import.meta.main) {
  try {
    const result = importBtcIssuerFile(process.argv.slice(2));
    console.log(`Issuer observations: ${result.added} added, ${result.changed} changed, ${result.stored} stored; newest ${result.lastDate ?? "none"}.`);
  } catch (e) {
    console.error(e instanceof Error && e.message.startsWith("Usage:") ? e.message : "Issuer import/export failed; check the selected input and output paths.");
    process.exitCode = 1;
  }
}

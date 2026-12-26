#!/usr/bin/env bun
import { writeWholeFieldRanking } from "../src/data/whole-field-ranking";

export async function wholeFieldCli(args: string[]) {
  const outputAt = args.indexOf("--output-dir"), outputDir = outputAt >= 0 ? args[outputAt + 1] : undefined;
  const refresh = args.includes("--refresh");
  const accepted = args.filter((_, i) => i !== outputAt && (outputAt < 0 || i !== outputAt + 1) && args[i] !== "--refresh");
  if (accepted.length || outputAt >= 0 && (!outputDir || outputDir.startsWith("--"))) throw new Error("Use --refresh and optional --output-dir PATH");
  const controller = new AbortController(), cancel = () => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { return await writeWholeFieldRanking({ outputDir, refresh, signal: controller.signal }); }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
if (import.meta.main) {
  try { console.log(JSON.stringify(await wholeFieldCli(process.argv.slice(2)))); }
  catch { console.error("Whole-field ranking failed; no completed snapshot was published. Existing snapshot retained."); process.exitCode = 1; }
}

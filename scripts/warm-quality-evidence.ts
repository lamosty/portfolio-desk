#!/usr/bin/env bun
import { warmQualityEvidence } from "../src/data/sec-evidence";
import { warmLargeUSQuality } from "../src/data/quality-warm";
export async function warmQualityCli(args: string[]) {
  const index = args.indexOf("--limit");
  const limit = index < 0 ? undefined : /^\d+$/.test(args[index + 1] ?? "") ? Number(args[index + 1]) : NaN;
  const largeUS = args.includes("--large-us"), cacheOnly = args.includes("--cached-only");
  const symbols = args.filter((a, i) => (index < 0 || i !== index && i !== index + 1) && a !== "--large-us" && a !== "--cached-only");
  if (largeUS && symbols.length) throw new Error("Choose --large-us or explicit symbols.");
  if (symbols.some(s => s.startsWith("-"))) throw new Error("Use explicit symbols and optional --limit 1–10");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { return largeUS ? await warmLargeUSQuality({ limit, cacheOnly, signal: controller.signal }) : await warmQualityEvidence(symbols, { limit, cacheOnly, signal: controller.signal }); }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
if (import.meta.main) {
  try { console.log(JSON.stringify(await warmQualityCli(process.argv.slice(2)))); }
  catch (e) { console.error(e instanceof Error && e.message.includes("SEC_USER_AGENT") ? e.message : "Quality evidence warm failed or was cancelled."); process.exitCode = 1; }
}

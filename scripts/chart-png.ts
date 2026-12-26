import { writeChartPng } from "../src/chart-png";

const args = process.argv.slice(2), symbol = args.shift();
try {
  if (!symbol || symbol.startsWith("--")) throw new Error("Usage: chart-png.ts SYMBOL [--monthly] [--out path]");
  let monthly = false, out: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--monthly") monthly = true;
    else if (args[i] === "--out" && args[i + 1] && !args[i + 1]!.startsWith("--")) out = args[++i];
    else throw new Error("Usage: chart-png.ts SYMBOL [--monthly] [--out path]");
  }
  console.log((await writeChartPng({ symbol, image: monthly ? "monthly" : "weekly", out })).path);
} catch (e) {
  console.error(e instanceof Error ? e.message : "Chart PNG failed."); process.exitCode = 1;
}

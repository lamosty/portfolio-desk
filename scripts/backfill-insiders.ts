import { loadThemes } from "../src/calc/themes";
import { flexPositions } from "../src/data/flex";
import { backfillInsiders } from "../src/data/sec";
import { liveSnapshot } from "../src/data/ibkr";

const args = process.argv.slice(2);
const value = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
try {
  const accepted = new Set(["--dry-run", "--symbols", "--quarters", "--max-filings", "--help"]);
  for (let i = 0; i < args.length; i++) {
    if (!accepted.has(args[i]!)) throw new Error("Unknown argument; use --help");
    if (!["--dry-run", "--help"].includes(args[i]!) && (!args[++i] || args[i]!.startsWith("--"))) throw new Error("Missing argument");
  }
  if (args.includes("--help")) {
    console.log("bun scripts/backfill-insiders.ts [--dry-run] [--symbols AAA,BBB] [--quarters N] [--max-filings N]\nDefault: configured themes plus live holdings/option underlyings, with dated local holdings as fallback. Actual full bar ranges bound each issuer's filings and purchases. Oldest unfinished quarters first; rerun resumes. Limits bound work per invocation, not coverage claims. No orders, paid sources, new credentials or service.");
  } else {
    const dryRun = args.includes("--dry-run"), explicit = value("--symbols")?.split(",");
    const themes = Object.entries(loadThemes().universes).filter(([k]) => !k.startsWith("_") && k !== "inverse").flatMap(([, xs]) => xs);
    const local = flexPositions(), held = (local?.positions ?? []).filter((p) => ["STK", "OPT"].includes(p.assetClass)).map((p) => p.option?.underlying ?? p.symbol);
    let heldSource = local ? "dated local statement" : "unavailable";
    if (!dryRun && !explicit) {
      try { const v = await liveSnapshot(); held.push(...v.positions.filter((p) => ["STK", "OPT"].includes(p.secType)).map((p) => p.option?.underlying ?? p.symbol)); heldSource = "ibkr_live"; }
      catch { /* Dated local positions remain explicit fallback coverage. */ }
    }
    const result = await backfillInsiders(explicit ?? [...themes, ...held], { dryRun,
      ...(value("--quarters") ? { quarters: Number(value("--quarters")) } : {}), ...(value("--max-filings") ? { maxFilings: Number(value("--max-filings")) } : {}),
      onQuarter: (r) => console.error(JSON.stringify(r)) });
    console.log(JSON.stringify({ heldSource: explicit ? "explicit symbol batch; account not queried" : heldSource, ...result }, null, 2));
    if ("quarters" in result && result.quarters.some((q) => typeof q === "object" && "status" in q && q.status === "incomplete; rerun to resume")) process.exitCode = 2;
  }
} catch (e) { console.error(`Insider backfill failed: ${e instanceof Error ? e.message : "unknown error"}`); process.exitCode = 1; }

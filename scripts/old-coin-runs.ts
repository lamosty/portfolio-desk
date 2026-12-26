#!/usr/bin/env bun
// Builds config/old-coin-runs.json, the listed blocks that sit off Satoshi's counter runs, from the counter-run table
// of the 6 December 2026 research (one row per listed block above 26,000: height, extranonce, run label, classification).
// Only public chain facts go into the file: a height, its run label and its kind.
//   bun scripts/old-coin-runs.ts <runs.csv>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { OLD_COIN_RUNS_FILE, parseOldCoinRuns, type OldCoinRunKind } from "../src/old-coin-watch";

const csv = process.argv[2];
if (!csv) throw new Error("Usage: old-coin-runs.ts <runs.csv>");
const [head, ...rows] = readFileSync(csv, "utf8").trim().split("\n").map(line => line.split(","));
const at = (name: string) => { const i = head!.indexOf(name); if (i < 0) throw new Error(`runs.csv has no ${name} column.`); return i; };
const blocks: { height: number; run: string; kind: OldCoinRunKind }[] = [];
for (const row of rows) {
  const run = row[at("run")]!, classification = row[at("classification")]!;
  if (classification === "Satoshi's run") continue;
  // A crossing block sits on both runs at once, so it is never called "not Satoshi's".
  const kind: OldCoinRunKind = run.startsWith("crossing-") ? "crossing" : classification === "a movers' run" ? "movers" : "other";
  blocks.push({ height: Number(row[at("height")]), run, kind });
}
const file = {
  source: "Counter-run reading of the listed blocks above height 26,000, 6 December 2026: height minus the coinbase extranonce per run, from public block data.",
  note: "movers: the main mover's run; crossing: where Satoshi's run crosses another miner's; other: another early miner's run.",
  blocks: blocks.sort((a, b) => a.height - b.height),
};
parseOldCoinRuns(JSON.stringify(file));
// One block per line, so a review reads the file as a table.
const text = JSON.stringify({ ...file, blocks: [] }, null, 1).replace(`"blocks": []`, `"blocks": [\n${file.blocks.map(b => `  ${JSON.stringify(b)}`).join(",\n")}\n ]`);
parseOldCoinRuns(text);
writeFileSync(join(ROOT, OLD_COIN_RUNS_FILE), text + "\n");
console.log(`${blocks.length} listed blocks off Satoshi's runs: ${["movers", "crossing", "other"].map(k => `${blocks.filter(b => b.kind === k).length} ${k}`).join(", ")}.`);

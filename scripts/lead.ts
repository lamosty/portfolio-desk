#!/usr/bin/env bun
import { config } from "../src/config";
import { parseTarget } from "../src/coplora-client";

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.some(arg => !["--build", "--json"].includes(arg))) {
      console.error("Use bun scripts/lead.ts [--build] [--json].");
      process.exitCode = 1;
    } else {
      const key = args.includes("--build") ? "buildLead" : "lead", link = config()[key];
      const conversation = link ? parseTarget(link) : undefined;
      if (!link) { console.error(`No ${key} configured in desk.config.json.`); process.exitCode = 1; }
      else if (!conversation) { console.error(`Invalid desk.config.json ${key}: expected a Coplora conversation or chat link on this board.`); process.exitCode = 1; }
      else console.log(args.includes("--json") ? JSON.stringify(conversation) : link);
    }
  } catch {
    console.error("Lead configuration unavailable: check lead/buildLead in desk.config.json.");
    process.exitCode = 1;
  }
}

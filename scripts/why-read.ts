#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { config } from "../src/config";
import { readLeadersView } from "../src/leaders";
import { completeWhyReads, dueWhyReadWatches, expireWhyReads, selectWhyReads, type WhyReadContext } from "../src/why-read";

if (import.meta.main) {
  const [command, file, published, terminal] = process.argv.slice(2), dataDir = config().dataDir;
  if (command === "check" && file) {
    let view = readLeadersView(dataDir);
    expireWhyReads(dataDir, view);
    view = readLeadersView(dataDir);
    const watching = view.asOf ? dueWhyReadWatches(dataDir, view.asOf) : [];
    const context = selectWhyReads(view, watching);
    if (context.rows.length) writeFileSync(file, JSON.stringify(context) + "\n", { mode: 0o600, flag: "wx" });
    console.log(context.rows.length ? `run: ${context.rows.length} pending rows` : "skip: no new flags awaiting a why-read");
  } else if (command === "complete" && file && published) {
    const context = JSON.parse(readFileSync(file, "utf8")) as WhyReadContext;
    console.log(`done: ${completeWhyReads(dataDir, context, JSON.parse(published), terminal)} flags linked to published notes and verdicts`);
  } else {
    console.error("usage: why-read.ts check <context-file> | complete <context-file> <published-note-paths-json>");
    process.exitCode = 2;
  }
}

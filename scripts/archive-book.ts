#!/usr/bin/env bun
import { archiveBook } from "../src/book-archive";

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  console.error("Usage: bun scripts/archive-book.ts [--name <archive-name> | --archive <data>/archive/<name>] [--book <data>/book]\n<data> is the desk data folder: DESK_DATA_DIR, else the configured one, else ~/.oml-desk.");
  process.exit(2);
}

try {
  const result = archiveBook({
    book: flagValue(args, "--book"),
    archive: flagValue(args, "--archive"),
    name: flagValue(args, "--name"),
  });
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

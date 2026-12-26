import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const syntheticCheckPair = { check: "synthetic-check.md", review: "synthetic-review.md", verdict: "agree" as const };

/** Saved, distinct research notes for tests that exercise desk calls through log_idea. */
export function writeCheckPair(dir: string, symbols: string[]) {
  mkdirSync(join(dir, "notes"), { recursive: true });
  for (const [file, time] of [[syntheticCheckPair.check, "07:00"], [syntheticCheckPair.review, "08:00"]]) {
    writeFileSync(join(dir, "notes", file!), `---\ntitle: "Synthetic call evidence"\ncreatedAt: 2026-01-01T${time}:00Z\nsource: interactive\nsymbols: ${JSON.stringify(symbols)}\nsources: []\n---\nSynthetic research only.\n`);
  }
  return syntheticCheckPair;
}

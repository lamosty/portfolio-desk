import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Routine watch lines that reach no conversation are kept here, one JSON row per line in one file per UTC day
// under <root>/watch-quiet, so a later read can show what was seen and not sent.
// A failed write is swallowed: a routine line is never worth a failed watch run.
export function logQuietWatch(root: string, watch: string, lines: string[], now: number): void {
  if (!lines.length) return;
  try {
    const dir = join(root, "watch-quiet"), at = new Date(now).toISOString();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, `${at.slice(0, 10)}.jsonl`), lines.map(text => JSON.stringify({ at, watch, text }) + "\n").join(""), { mode: 0o600 });
  } catch { /* swallowed by design */ }
}

// How many lines each watch silenced in the last 24 hours, for the first read of a session.
// Counts and file paths only: a row's text never leaves the log, and nothing here can throw.
export function quietWatchCounts(root: string, now: number): { hours: 24; counts: Record<string, number>; files: string[] } {
  const counts = new Map<string, number>(), files: string[] = [], from = now - 24 * 3600_000;
  const dir = join(root, "watch-quiet");
  for (const day of new Set([new Date(from).toISOString().slice(0, 10), new Date(now).toISOString().slice(0, 10)])) {
    const file = join(dir, `${day}.jsonl`);
    let body: string;
    try { if (!existsSync(file)) continue; files.push(file); body = readFileSync(file, "utf8"); } catch { continue; }
    for (const line of body.split("\n")) {
      try {
        const row = JSON.parse(line) as { at?: unknown; watch?: unknown } | null;
        const at = typeof row?.at === "string" ? Date.parse(row.at) : NaN;
        if (typeof row?.watch === "string" && at > from && at <= now) counts.set(row.watch, (counts.get(row.watch) ?? 0) + 1);
      } catch { /* a broken line is skipped */ }
    }
  }
  return { hours: 24, counts: Object.fromEntries(counts), files };
}

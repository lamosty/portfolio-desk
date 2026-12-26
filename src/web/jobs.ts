import { closeSync, existsSync, fstatSync, openSync, readSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Only recorded run metadata, never agent prose, file mtime or the shared credit ledger. */
export function recentJobs(dataDir: string) {
  const dir = join(dataDir, "logs");
  const index = join(dir, "runs.jsonl");
  if (existsSync(index)) {
    let unreadable = 0;
    const timestamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));
    const recorded = readFileSync(index, "utf8").split("\n").filter(l => l.trim()).flatMap(line => {
      try {
        const r = JSON.parse(line);
        if (typeof r.job !== "string" || !timestamp(r.startedAt)) throw new Error("Invalid record");
        const exitCode = Number.isInteger(r.exitCode) ? r.exitCode : null;
        return [{ job: r.job, start: r.startedAt, startBasis: "logged", end: timestamp(r.endedAt) ? r.endedAt : null,
          engine: typeof r.engine === "string" ? r.engine : null, model: typeof r.model === "string" ? r.model : null,
          exitCode, outcome: exitCode === null ? "unknown" : exitCode === 0 ? "ok" : exitCode === 3 ? "alert" : exitCode === 124 ? "timeout" : "failed",
          marketDataCredits: typeof r.marketDataCredits === "number" && Number.isFinite(r.marketDataCredits) && r.marketDataCredits >= 0 ? r.marketDataCredits : null }];
      } catch { unreadable++; return []; }
    }).sort((a, b) => b.start.localeCompare(a.start));
    const runs = recorded.slice(0, 50);
    return { runs, total: recorded.length, returned: runs.length, omitted: Math.max(0, recorded.length - 50), unreadable,
      coverage: "Newest 50 structured runs.jsonl records. Only recorded timestamps, engine/model, exit and interval credit totals; no transcript or note content. Malformed records are counted as unreadable." };
  }
  const files = existsSync(dir) ? readdirSync(dir).flatMap((name) => {
    const m = /^job-(.+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2})(?:-\d{2})?\.(?:log|jsonl)$/.exec(name);
    return m ? [{ name, job: m[1]!, start: `${m[2]!.slice(0, 13)}:${m[2]!.slice(14)}:00Z` }] : [];
  }).sort((a, b) => b.start.localeCompare(a.start) || a.name.localeCompare(b.name)) : [];
  let unreadable = 0;
  const runs = files.slice(0, 50).flatMap(({ name, job, start }) => {
    let text: string;
    try {
      const fd = openSync(join(dir, name), "r");
      try {
        const size = fstatSync(fd).size, n = Math.min(size, 32768), head = Buffer.alloc(n);
        readSync(fd, head, 0, n, 0);
        text = head.toString("utf8");
        if (size > n) {
          const tail = Buffer.alloc(Math.min(size - n, 32768));
          readSync(fd, tail, 0, tail.length, size - tail.length);
          // Discard a partial line at the tail boundary.
          text += "\n" + tail.toString("utf8").split("\n").slice(1).join("\n");
        }
      } finally { closeSync(fd); }
    } catch { unreadable++; return []; }
    let end: string | null = null, engine: string | null = null, model: string | null = null;
    let exitCode: number | null = null, marketDataCredits: number | null = null;
    let startBasis = "filename (UTC, minute precision)", outcome = "unknown";
    const timestamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));
    const lines = text.split(/\r?\n/);
    // CLI metadata lives before the transcript, so a quoted model line in research isn't attribution.
    const header = lines.slice(0, 32).join("\n").split(/^user\s*$|^assistant\s*$/m)[0]!;
    if (/^OpenAI Codex v/m.test(header)) engine = "Codex";
    else if (/^Claude Code v/m.test(header)) engine = "Claude";
    model = /^model:\s*(\S[^\r\n]*)$/mi.exec(header)?.[1]?.trim() ?? null;
    for (const line of lines) {
      let meta: Record<string, unknown>;
      try { meta = JSON.parse(line); } catch { continue; }
      if (!meta || typeof meta !== "object" || !["job_start", "job_end"].includes(String(meta.event))) continue;
      if (meta.job !== undefined && meta.job !== job) continue;
      if (timestamp(meta.startedAt)) { start = meta.startedAt; startBasis = "logged"; }
      if (timestamp(meta.endedAt)) end = meta.endedAt;
      if (typeof meta.engine === "string") engine = meta.engine;
      if (typeof meta.model === "string") model = meta.model;
      if (typeof meta.exitCode === "number" && Number.isInteger(meta.exitCode)) exitCode = meta.exitCode;
      if (typeof meta.marketDataCredits === "number" && Number.isFinite(meta.marketDataCredits) && meta.marketDataCredits >= 0) marketDataCredits = meta.marketDataCredits;
    }
    const terminal = lines.filter((l) => l.trim()).at(-1) ?? "";
    if (exitCode !== null) outcome = exitCode === 0 ? "ok" : exitCode === 3 ? "alert" : exitCode === 124 ? "timeout" : "failed";
    else if (/^ALERT:/.test(terminal)) outcome = "alert";
    return [{ job, start, startBasis, end, engine, model, outcome, exitCode, marketDataCredits }];
  }).sort((a, b) => b.start.localeCompare(a.start));
  return { runs, total: files.length, returned: runs.length, omitted: Math.max(0, files.length - 50), unreadable,
    coverage: "Newest 50 job-*.log/jsonl files; reads at most 32 KiB at each end. Filename starts are UTC to the minute. End, exit status and credits are null/unknown unless recorded; a terminal ALERT: follows the runner's alert convention. CLI model headers and job_start/job_end JSON metadata only; no note attribution or budget-balance inference." };
}

// Counts the native Claude and Codex sessions that worked in this repository or its .desk-runtime
// releases, per day in the desk's time zone and kind, for the scoreboard's effort line. Kind comes
// from the session title; the file it writes holds only counts and the time it ran, never titles
// or content. Exam runs, worktrees, Claude subagents and Codex native subagents are left out.
// Usage: bun scripts/count-sessions.ts
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { config } from "../src/config";
import { deskDate, sessionsFile, type SessionCounts, type SessionKind } from "../src/effort";

// Older days are not counted: only transcripts changed since then are read, which keeps a weekly
// run off the gigabytes of older history, and the scoreboard needs 30 days.
const DAYS = 45;
const day = (t: unknown) => { const ms = Date.parse(String(t)); return Number.isFinite(ms) ? deskDate(ms) : ""; };
type Session = { day: string; name: string; entry: string; edited: boolean };

/** The main checkout, also when this script runs from a release under <repo>/.desk-runtime/. */
export function repoRoot(scriptDir = import.meta.dir) {
  const root = resolve(scriptDir, "..");
  const at = root.indexOf("/.desk-runtime/");
  return at < 0 ? root : root.slice(0, at);
}

export function sessionKind(s: Session): SessionKind {
  const n = s.name.toLowerCase();
  if (/contrarian/.test(n)) return "contrarian";
  if (/results[- ](check|verdict)/.test(n)) return "check writer";
  if (/committee|panel|tournament|persona|angle/.test(n)) return "committee";
  if (/\bjob\b|scheduled|^oml-desk .*(morning|research|postclose|newswatch|weekly)|hourly|market watch|x read|xread|newswatch|premarket|post-?close/.test(n)
    || s.entry === "sdk-cli" || s.entry === "codex_exec") return "scheduled job";
  if (/review|auditor/.test(n)) return "reviewer";
  if (/check/.test(n)) return "check writer";
  if (s.edited || /build|builder|commit|deploy|release/.test(n)) return "build";
  return "other";
}

const walk = (dir: string, since: number, out: string[] = []) => {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, since, out);
    else if (e.name.endsWith(".jsonl") && statSync(p).mtimeMs >= since) out.push(p);
  }
  return out;
};
const lines = (f: string) => createInterface({ input: createReadStream(f), crlfDelay: Infinity });

async function claudeSessions(home: string, repo: string, since: number) {
  const projects = join(home, ".claude", "projects"), encode = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");
  const own = encode(repo), releases = encode(`${repo}/.desk-runtime/`);
  const edits = new RegExp(`${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(\\.desk-runtime/[^/]+/)?(src|scripts|test|jobs|web|ops|exam|docs)/`);
  const out: Session[] = [];
  if (!existsSync(projects)) return out;
  for (const dir of readdirSync(projects).filter(d => d === own || d.startsWith(releases))) {
    // Top-level transcripts only; subagent transcripts sit in nested folders.
    for (const f of walk(join(projects, dir), since).filter(f => dirname(f) === join(projects, dir))) {
      let first = "", custom = "", ai = "", entry = "", edited = false;
      for await (const l of lines(f)) {
        if (!edited && l.includes('"tool_use"') && /"name":"(Edit|Write)"/.test(l)) {
          try {
            for (const c of JSON.parse(l).message?.content ?? [])
              if (c?.type === "tool_use" && (c.name === "Edit" || c.name === "Write") && edits.test(String(c.input?.file_path))) edited = true;
          } catch {}
        }
        if (l.startsWith('{"type":"custom-title"')) { try { custom = JSON.parse(l).customTitle ?? custom; } catch {} }
        else if (l.startsWith('{"type":"ai-title"')) { try { ai = JSON.parse(l).aiTitle ?? ai; } catch {} }
        if (!first) first = l.match(/"timestamp":"(20\d\d-[^"]+)"/)?.[1] ?? "";
        if (!entry) entry = l.match(/"entrypoint":"([^"]+)"/)?.[1] ?? "";
      }
      if (first) out.push({ day: day(first), name: custom || ai, entry, edited });
    }
  }
  return out;
}

async function codexSessions(home: string, repo: string, since: number) {
  const codex = join(home, ".codex"), names: Record<string, string> = {};
  const index = join(codex, "session_index.jsonl");
  if (existsSync(index)) for (const l of readFileSync(index, "utf8").split("\n").filter(Boolean)) {
    try { const j = JSON.parse(l); names[j.id] = j.thread_name; } catch {}
  }
  const patch = new RegExp(`${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\s]*/(src|scripts|test|jobs|web|ops|exam|docs)/|\\*\\*\\* (Update|Add|Delete) File: (src|scripts|test|jobs|web|ops|exam|docs)/`);
  const out: Session[] = [];
  for (const f of [...walk(join(codex, "sessions"), since), ...walk(join(codex, "archived_sessions"), since)]) {
    let meta: any, n = 0, edited = false;
    for await (const l of lines(f)) {
      if (n++ === 0) {
        try { const j = JSON.parse(l); if (j.type === "session_meta") meta = { ...j.payload, ts: j.payload?.timestamp ?? j.timestamp }; } catch {}
        const cwd = String(meta?.cwd ?? "");
        if (cwd !== repo && !cwd.startsWith(`${repo}/`)) { meta = undefined; break; }
        // Native subagents are part of their parent session.
        if (typeof meta.source === "object") { meta = undefined; break; }
        continue;
      }
      if (!edited && l.includes("*** ") && l.includes(" File: ")) {
        try {
          const p = JSON.parse(l).payload ?? {}, input = String(p.input ?? p.arguments ?? "");
          if (/_call$/.test(String(p.type)) && /apply_patch|\*\*\* Begin Patch/.test(input + p.name) && patch.test(input)) edited = true;
        } catch {}
      }
    }
    if (meta) out.push({ day: day(meta.ts), name: names[meta.id] ?? "", entry: String(meta.originator ?? ""), edited });
  }
  return out;
}

export async function countSessions(home = homedir(), repo = repoRoot(), now = new Date()): Promise<SessionCounts> {
  const sinceMs = now.getTime() - DAYS * 864e5, since = deskDate(sinceMs);
  const all = [...await claudeSessions(home, repo, sinceMs), ...await codexSessions(home, repo, sinceMs)];
  const days: SessionCounts["days"] = {};
  for (const s of all.filter(s => s.day >= since)) {
    const kinds = days[s.day] ??= {}, kind = sessionKind(s);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  return { countedAt: now.toISOString(), since, days: Object.fromEntries(Object.entries(days).sort()) };
}

if (import.meta.main) {
  const counts = await countSessions();
  const file = sessionsFile(config().dataDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(counts, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
  const total = Object.values(counts.days).reduce((sum, kinds) => sum + Object.values(kinds).reduce((s, n) => s + (n ?? 0), 0), 0);
  console.log(`Counted ${total} sessions over ${Object.keys(counts.days).length} days since ${counts.since}.`);
}

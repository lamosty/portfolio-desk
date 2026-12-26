// Runner-owned drafts: engines cannot publish research until they finish successfully.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

const [command, dir, target, job, contextFile] = process.argv.slice(2);
const text = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const noteFile = (name: string) => name.endsWith(".md") || name.endsWith(".note-meta.json");
if (command === "serve") {
  process.env.DESK_DATA_DIR = dir;
  const baseline = JSON.parse(text(join(dir!, "baseline.json")) || "{}");
  if (baseline.job !== undefined) {
    // Prepared jobs write through the existing live logs link. Never fork usage into a
    // copied draft ledger or infer a job from a note, credential or overlapping run total.
    if (typeof baseline.liveDataDir !== "string" || resolve(baseline.liveDataDir) === resolve(dir!)
      || realpathSync(join(dir!, "logs")) !== realpathSync(join(baseline.liveDataDir, "logs"))) throw new Error("Invalid runner MarketData ledger boundary.");
    const { setMarketDataJob } = await import("../src/data/marketdata");
    setMarketDataJob({ source: "runner", job: baseline.job, runId: baseline.runId });
  }
  await import("../src/server.ts");
} else if (command === "prepare") {
  const runId = crypto.randomUUID();
  const { validMarketDataJob } = await import("../src/data/marketdata-usage");
  if (job !== undefined && !validMarketDataJob({ source: "runner", job, runId })) throw new Error("Invalid runner job label.");
  const { config } = await import("../src/config.ts");
  const { OWNER_POSTS_FILE, ownerPostsText } = await import("../src/owner-posts");
  const cfg = config();
  let machineAlarmRead: string | undefined;
  let ownerReply: unknown;
  if (job === "reply" && contextFile) {
    const context = JSON.parse(readFileSync(contextFile, "utf8"));
    if (context.kind === "owner_reply" && context.channel !== "page") {
      const { ownerInputWitnesses } = await import("../src/idea-journal");
      const witnesses = ownerInputWitnesses(cfg.dataDir, context.newMessages ?? []);
      if (!witnesses.length) throw new Error("Owner reply requires retained private owner input.");
      ownerReply = witnesses.at(-1);
    }
    if (context.kind === "alarm_reply") {
      const { alarmReadTurns } = await import("../src/alarm-read");
      const alarm = context.alarmReads?.[0];
      const retained = alarmReadTurns(cfg.dataDir).find(t => t.id === alarm?.id && t.status === "claimed");
      if (!retained || context.alarmReads.length !== 1 || context.newMessages?.length !== 0 || context.ownerInputWitnesses?.length !== 0
        || JSON.stringify(retained) !== JSON.stringify(alarm)) throw new Error("Invalid machine alarm reply provenance.");
      machineAlarmRead = retained.id;
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const shared of ["provider-usage", "flex", "insider-history", "earnings-confirmations", "account-readings"]) mkdirSync(join(cfg.dataDir, shared), { recursive: true, mode: 0o700 });
  // The state readers (agreements, desk view, weekly page, state rebuild) refuse symlinked files, folders and
  // locks, so a linked draft gave every job "unavailable" for them while the run still counted as done. Jobs
  // only read these records, so the draft gets real copies taken under each store's own lock, and its own
  // empty locks, which the readers create on first use.
  const { AGREEMENTS_AUTHORITY_FILES, withAgreementsLock } = await import("../src/agreements");
  const { DESK_VIEW_FILE, withDeskViewLock } = await import("../src/desk-view");
  const { WEEKLY_DIR } = await import("../src/weekly-page");
  const { BOOK_STATE_FILE } = await import("../src/book-state");
  const { PROJECTION_FILE } = await import("../src/projection");
  const frozen = new Set([...AGREEMENTS_AUTHORITY_FILES, DESK_VIEW_FILE, WEEKLY_DIR, BOOK_STATE_FILE, PROJECTION_FILE,
    "standing-plans.json", "level-watch-state.json", "level-watch-status.json"]);
  const ownLocks = new Set(["agreements.lock", "desk-view.lock", "book-state.lock", "level-watch.lock"]);
  const freeze = (names: string[]) => { for (const name of names) if (existsSync(join(cfg.dataDir, name))) cpSync(join(cfg.dataDir, name), join(dir, name), { recursive: true, dereference: true }); };
  withAgreementsLock(cfg.dataDir, () => freeze([...AGREEMENTS_AUTHORITY_FILES]), 30_000);
  withDeskViewLock(cfg.dataDir, () => freeze([DESK_VIEW_FILE]), 30_000);
  freeze([...frozen].filter(name => !AGREEMENTS_AUTHORITY_FILES.includes(name) && name !== DESK_VIEW_FILE));
  for (const name of readdirSync(cfg.dataDir)) {
    if (["job-drafts", "baseline.json", "ideas.lock", OWNER_POSTS_FILE].includes(name) || frozen.has(name) || ownLocks.has(name)) continue;
    const from = join(cfg.dataDir, name), to = join(dir, name);
    if (["notes", "ideas.jsonl", "state.json"].includes(name)) cpSync(from, to, { recursive: true, dereference: true });
    else if (name !== "desk.config.json") symlinkSync(resolve(from), to);
  }
  mkdirSync(join(dir, "notes"), { recursive: true });
  const ownerPosts = ownerPostsText(cfg.dataDir);
  if (ownerPosts) writeFileSync(join(dir, OWNER_POSTS_FILE), ownerPosts, { mode: 0o600, flag: "wx" });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ...cfg, dataDir: dir }), { mode: 0o600 });
  writeFileSync(join(dir, "baseline.json"), JSON.stringify({
    runId,
    invocationId: target,
    ...(machineAlarmRead ? { machineAlarmRead } : {}),
    ...(ownerReply ? { ownerReply } : {}),
    liveDataDir: cfg.dataDir,
    ...(job !== undefined ? { job } : {}),
    ideas: text(join(dir, "ideas.jsonl")),
    ownerPosts,
    notes: Object.fromEntries(readdirSync(join(dir, "notes")).filter(noteFile).map(n => [n, hash(text(join(dir, "notes", n)))])),
  }), { mode: 0o600 });
} else if (command === "check-state") {
  // Read the draft exactly as its desk server will; prints one line naming what failed.
  process.env.DESK_DATA_DIR = dir;
  const { unreadableJobState } = await import("../src/job-state");
  let failed: string[];
  try { failed = unreadableJobState(dir!); } catch (e) { failed = [`state check (${e instanceof Error ? e.message : "failed"})`]; }
  // The line reaches the morning read, so reader errors keep only the file name of any path they quote.
  if (failed.length) { console.log(`desk state unreadable: ${failed.join("; ")}`.replace(/(?:\/[^\s/'"()]+)+\/([^\s/'"()]+)/g, "$1").replace(/\s+/g, " ").slice(0, 600)); process.exitCode = 1; }
} else if (command === "publish") {
  const { publishJob } = await import("../src/job-publication");
  const { readNotes } = await import("../src/store");
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
  try {
    const result = await publishJob(dir!, target!, controller.signal);
    const published = new Set(result.published);
    // Preserve every durable revision, but expose its current visible report.
    console.log(JSON.stringify(readNotes(target).filter(n => published.has(n.file) || n.previousFiles?.some(file => published.has(file))).map(n => "notes/" + n.file)));
  } catch { console.error("Research publication failed; draft retained."); process.exitCode = 1; }
} else if (command === "limit") {
  const raw = text(dir).replace(/\x1b\[[0-9;]*m/g, "");
  const terminal = (value: string) => value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1) ?? "";
  let last = terminal(raw), engineError = false;
  if (target === "claude") {
    // JSON output wraps the same terminal quota message; inspect it before publishing.
    try {
      let result;
      try { result = JSON.parse(raw); }
      catch { result = raw.split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }).findLast(event => event?.type === "result"); }
      if (!result) throw new Error();
      engineError = result.is_error === true;
      if (typeof result.result === "string") last = terminal(result.result);
    } catch { /* Text output remains supported. */ }
  }
  // Terminal messages seen in retained CLI logs. Recovered tool errors earlier in a run are irrelevant.
  // z.ai business codes: docs.z.ai/api-reference/api-code (quota fixtures use documented messages).
  const apiLimit = /"error"\s*:\s*\{.*"code"\s*:\s*"?(?:1113|1302|1305|1308|1310|131[6-9]|132[01])"?(?=[,\s}])/.test(last);
  const apiMessage = /^(?:Error: |API Error: (?:429 )?)(?:Rate limit reached for requests|The service may be temporarily overloaded|Usage limit reached for |Weekly\/Monthly Limit Exhausted|Insufficient balance or no resource package)/.test(last);
  const hit = target === "codex" ? /^ERROR: (?:Selected model is at capacity\.|You['’]ve hit your usage limit[ .])/.test(last)
    : target === "claude" ? /^You['’]ve (?:reached your .* limit\.|hit your limit)/.test(last) || apiLimit || apiMessage
    : target === "opencode" ? apiLimit || apiMessage : false;
  if (hit) {
    const reported = last.match(/"message"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
    const message = reported ? JSON.parse(reported) : last;
    console.log(JSON.stringify({ limitKind: target === "codex" ? /^ERROR: You['’]ve hit your usage limit/.test(last) ? "usage" : "capacity" : /^You['’]ve (?:reached your .* limit\.|hit your limit)/.test(last) ? "usage" : "other", resetAt: message.match(/(?:\b(?:resets?|will reset)\s+(?:at\s+)?|\btry again at\s+)(.+?)(?:\s*[·|]\s*|$)/i)?.[1].replace(/\.$/, "") ?? null }));
  } else if (engineError) process.exit(1);
} else throw new Error("Unknown runner operation");

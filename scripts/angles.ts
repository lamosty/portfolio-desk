#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { config, deskTimeZone, ROOT } from "../src/config";
import { conversationPause, createCoploraClient, parseTarget } from "../src/coplora-client";
import { notifyJobLead, watchTriageLink } from "../src/level-notify";
import { readLeadersView } from "../src/leaders";
import { whyReadSummary } from "../src/why-read";
import { anglesBrief, anglesNoteFinder, anglesRoles, anglesRunId, BOOK_FILE, feedbackFile, installWeeklyPage, LONG_VIEW_PREVIOUS, longViewPrevious, longViewSeedFile, newsDigest, noticeLine, PACK_FILES, portfolioQuestion, readableEvidence, RECORDS_FILE, runAngles, tellFailure, type AgentRecord, type AnglesRun, type RoleKey } from "../src/angles";
import { applyDeskViewChanges } from "../src/angles-desk-view";
import { loadOutsideForRead, loadSignsForRead } from "../src/store-readers";
import { readBookState } from "../src/book-state";
import { businessTestList, TEST_WEIGHT_PCT } from "../src/business-tests";
import { readDeskView } from "../src/desk-view";
import { knownFund, nyDate } from "../src/grade";

/** The evidence pack, taken once by code: eight agents calling the broker at once would share one client ID, and every
 *  lens must read the same numbers. */
const TOOLS = [
  ["account", {}], ["market", {}], ["macro", { extra: ["IC4WSA", "SAHMREALTIME"] }], ["forced_flow", { days: 30 }],
  ["scoreboard", { limit: 20 }], ["whats_new", { peek: true }],
] as const;
async function capture(dir: string) {
  const client = new Client({ name: "desk-angles-evidence", version: "1.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", "--silent", "src/server.ts"], cwd: ROOT, stderr: "ignore",
    env: { ...process.env, DESK_IBKR_CLIENT_ID: process.env.DESK_IBKR_CLIENT_ID ?? "200" } as Record<string, string> }));
  const failed: string[] = [];
  try {
    for (const [name, args] of TOOLS) {
      try {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
        const text = (result.content as { type: string; text?: string }[]).flatMap(part => part.type === "text" && part.text ? [part.text] : []).join("\n");
        if (result.isError) failed.push(name);
        writeFileSync(join(dir, `${name}.md`), `# ${name}, captured ${new Date().toISOString()}\n\n${readableEvidence(text)}`, { mode: 0o600 });
      } catch { failed.push(name); }
    }
  } finally { await client.close(); }
  return failed;
}

async function main(argv: string[]) {
  const dryRun = argv[0] === "--dry-run", resume = argv[0] === "--resume" ? argv[1] ?? "" : undefined;
  const rest = dryRun ? argv.slice(1) : resume !== undefined ? argv.slice(2) : argv;
  if (resume !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}$/.test(resume) || rest.length > 1 || rest[0]?.startsWith("--")) {
    console.error('Usage: scripts/run-angles.sh [--dry-run | --resume <run id>] ["question for the whole portfolio"]'); return 2;
  }
  const cfg = config(), now = Date.now(), lead = parseTarget(cfg.lead);
  if (!dryRun && !lead) { console.error("No lead conversation is configured in desk.config.json; nothing started."); return 1; }
  const id = resume ?? anglesRunId(now) + (dryRun ? "-dry" : "");
  const dir = join(cfg.dataDir, "angles", id), evidenceDir = join(dir, "evidence"), state = join(dir, "state.json");
  let startedAt = new Date(now).toISOString(), previous: AgentRecord[] | undefined;
  if (resume) {
    // A resumed run reads the pack its lenses read and keeps their saved notes; the old record is kept beside the new one.
    if (!existsSync(state) || !existsSync(evidenceDir)) { console.error(`No run ${id} to resume: its record or its evidence pack is missing.`); return 1; }
    const before = JSON.parse(readFileSync(state, "utf8")) as { startedAt: string; agents?: AgentRecord[] };
    startedAt = before.startedAt; previous = before.agents;
    copyFileSync(state, join(dir, `state-before-resume-${now}.json`));
  } else {
    mkdirSync(join(cfg.dataDir, "angles"), { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 }); mkdirSync(evidenceDir, { mode: 0o700 });
  }
  const roles = anglesRoles(id);
  const templates = Object.fromEntries(roles.map(role => [role.key, readFileSync(join(ROOT, role.template), "utf8")])) as Record<RoleKey, string>;
  const run: AnglesRun = { id, dir, startedAt, question: portfolioQuestion(rest[0]), evidenceDir, feedback: feedbackFile(cfg.dataDir), templates, previous };
  const problems: string[] = [];
  if (!existsSync(run.feedback) || !statSync(run.feedback).size) problems.push(`Missing or empty feedback file: ${run.feedback}`);
  const notes = join(cfg.dataDir, "notes");

  // The effort line counts sessions from the transcripts; a failed count leaves the line saying so, which is no reason to stop.
  const counted = resume ? undefined : Bun.spawnSync([process.execPath, "run", "--silent", "scripts/count-sessions.ts"], { cwd: ROOT, stdout: "ignore", stderr: "ignore" });
  if (!resume) {
    const owner = join(cfg.dataDir, "owner.md");
    if (existsSync(owner)) copyFileSync(owner, join(evidenceDir, "owner.md")); else problems.push(`Missing owner file: ${owner}`);
    writeFileSync(join(evidenceDir, "digests.md"), newsDigest(notes, now), { mode: 0o600 });
    let records: string;
    try {
      const signs = loadSignsForRead(undefined, cfg.dataDir), outside = loadOutsideForRead(undefined, cfg.dataDir);
      records = `# Desk view warning signs and outside-calendar records, captured ${new Date(now).toISOString()}\n\n${readableEvidence(JSON.stringify({ signs: signs.signs, outside: outside.outside, errors: [...signs.errors, ...outside.errors] }))}`;
    } catch { records = "Desk view warning signs and outside-calendar records could not be read for this run.\n"; }
    let tests: string;
    try {
      const book = readBookState(cfg.dataDir), view = readDeskView(cfg.dataDir);
      tests = !book.ok ? `The list could not be built: ${book.error}` : !view.ok ? `The list could not be built: ${view.error}`
        : businessTestList({ asOf: book.data.account.asOf, positions: book.data.positions }, view.data.holdings, nyDate(new Date(now).toISOString()), symbol => knownFund(symbol, cfg.dataDir));
    } catch { tests = "The list could not be built from the saved account reading and the desk's view."; }
    writeFileSync(join(evidenceDir, RECORDS_FILE), `${records.trimEnd()}\n\n# Business tests of every single company at ${TEST_WEIGHT_PCT}% of the portfolio or more\n\n${tests}\n`, { mode: 0o600 });
    try {
      const view = readLeadersView(cfg.dataDir, new Date(now));
      const row = ({ theme, ...r }: (typeof view.groups)[number]) => r;
      const flags = view.flags.map(({ theme, ...flag }) => ({ ...flag, whyRead: whyReadSummary(flag.whyRead) }));
      writeFileSync(join(evidenceDir, "leaders.md"), `# Price first, captured ${new Date(now).toISOString()}\n\n${readableEvidence(JSON.stringify({
        ...view, groups: view.groups.map(row), indexes: view.indexes.map(row), crossAssets: view.crossAssets.map(row), flags,
        openWhyReads: flags.filter(f => f.whyRead.status === "pending" || f.whyRead.watchStatus === "watching" || f.whyRead.check && f.whyRead.check.status !== "done"),
      }))}`, { mode: 0o600 });
    } catch { problems.push("The stored leaders list for the evidence pack could not be read."); }
    try {
      problems.push(...(await capture(evidenceDir)).map(name => `The ${name} call for the evidence pack failed; see ${join(evidenceDir, `${name}.md`)}.`));
    } catch { problems.push("The evidence pack's desk calls failed."); }
  }
  // Written on a resume too when missing, so a run packed before the long view existed can still be resumed.
  const longViewFile = join(evidenceDir, LONG_VIEW_PREVIOUS);
  if (!existsSync(longViewFile)) writeFileSync(longViewFile, longViewPrevious(notes, longViewSeedFile(cfg.dataDir), id), { mode: 0o600 });
  for (const file of [...Object.keys(PACK_FILES), BOOK_FILE, LONG_VIEW_PREVIOUS]) if (!existsSync(join(evidenceDir, file)) && !problems.some(p => p.includes(file))) problems.push(`The evidence pack has no ${file}.`);

  if (dryRun) {
    const briefs = join(dir, "briefs"); mkdirSync(briefs, { mode: 0o700 });
    const planned = roles.map(role => {
      const text = anglesBrief(role, run, role.kind === "judge" || role.kind === "review" ? "(the lens notes, and for the review the judge's draft, are named when they exist)" : undefined);
      writeFileSync(join(briefs, `${role.key}.md`), text, { mode: 0o600 });
      return { key: role.key, name: `Angles ${id} / ${role.key}`, ...role.engine, title: role.title, briefBytes: text.length };
    });
    console.log(JSON.stringify({ runDir: dir, sessionsCounted: counted?.exitCode === 0, planned, problems }, null, 1));
    return problems.length ? 1 : 0;
  }
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
  // A notice the lead's conversation does not accept goes once to the watch triage seat, when one is configured.
  const notifyFailure = (text: string) => notifyJobLead(cfg.lead, text, controller.signal), triage = watchTriageLink(cfg);
  const notifyFallback = triage === cfg.lead ? undefined : (text: string) => notifyJobLead(triage, text, controller.signal);
  if (problems.length) {
    const notice = await tellFailure(`Angles ${id} did not start: ${problems.join(" ")}`, notifyFailure, notifyFallback);
    console.error(`${problems.join("\n")}\nAngles ${id} did not start; ${noticeLine(notice)}.`);
    return 1;
  }
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(now));
  const { ok, page, notice } = await runAngles(run, { client: createCoploraClient(), lead: lead!, findNote: anglesNoteFinder(notes, id),
    installPage: input => installWeeklyPage(cfg.dataDir, { runId: id, date, ...input }),
    applyChanges: input => applyDeskViewChanges(cfg.dataDir, input.final),
    notifyFailure, notifyFallback, now: Date.now, pause: ms => conversationPause(ms, controller.signal), signal: controller.signal });
  // Without a failure notice, the run's own report reached the lead; a failed report goes through the notice instead.
  console.log(ok ? `Angles ${id} finished; the weekly page is ${page}.` : `Angles ${id} stopped or its page was not installed; ${notice ? noticeLine(notice) : "the lead was told"}. Record: ${join(dir, "state.json")}`);
  return ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
